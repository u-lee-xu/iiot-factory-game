# -*- coding: utf-8 -*-
"""沙盒单步重置 API 回归测试。

前置：
  - 平台服务运行在 :3000
  - public/textbook/labs/all.json 存在（教材站/测试环境）
  - 环境变量 TEACHER_TOKEN：教师 token（测试创建/删除学生 + 403 用例）
用法：
  TEACHER_TOKEN=xxx python3 tests/lab_step_reset_api.py
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get("SERVER", "http://127.0.0.1:3000")
TEACHER = os.environ.get("TEACHER_TOKEN", "").strip()
STAMP = str(int(time.time() * 1000))
NAME = "步重置测试_" + STAMP
EMPTY_NAME = "步重置空测试_" + STAMP

passed = []
failed = []


def check(name, ok, detail=""):
    if ok:
        passed.append(name)
        print("PASS  " + name)
    else:
        failed.append(name)
        print("FAIL  " + name + ((" → " + str(detail)) if detail else ""))


def call(method, path, body=None, token=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(BASE + path, data=data, method=method)
    if body is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw}


def login(name):
    return call("POST", "/api/login", {"name": name, "password": "123456"})


def main():
    if not TEACHER:
        print("需要 TEACHER_TOKEN 环境变量", file=sys.stderr)
        return 2

    # 创建测试学生
    r = call("POST", "/api/teacher/students", {"students": [
        {"name": NAME, "studentId": "", "className": ""},
        {"name": EMPTY_NAME, "studentId": "", "className": ""},
    ]}, TEACHER)
    if not (r[0] == 200 and r[1].get("ok")):
        print("创建测试学生失败:", r, file=sys.stderr)
        return 2
    try:
        code, j = login(NAME)
        if not (code == 200 and j.get("ok")):
            print("登录测试学生失败:", code, j, file=sys.stderr)
            return 2
        student = j["token"]
        code, j = login(EMPTY_NAME)
        if not (code == 200 and j.get("ok")):
            print("登录空进度学生失败:", code, j, file=sys.stderr)
            return 2
        empty_student = j["token"]

        now = int(time.time() * 1000)
        code, j = call("PUT", "/api/lab/progress", {
            "lab": "all",
            "done": {"win-ipconfig": 1, "ubuntu-ipaddr": 1},
            "doneAt": {"win-ipconfig": now, "ubuntu-ipaddr": now + 1},
            "total": 67,
            "startedAt": now,
            "meta": {},
        }, student)
        check("完成两步", code == 200 and j.get("data", {}).get("doneCount") == 2, j)

        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"lab": "all", "stepId": "win-ipconfig"}, student)
        d = j.get("data") or {}
        tomb = (d.get("meta") or {}).get("stepResetAt", {}).get("win-ipconfig")
        check("重置目标步，其它步骤保留",
              code == 200 and not d.get("done", {}).get("win-ipconfig") and
              d.get("done", {}).get("ubuntu-ipaddr") == 1 and d.get("doneCount") == 1, j)
        check("step-reset 返回顶层 serverNow",
              isinstance(j.get("serverNow"), int) and abs(j["serverNow"] - int(time.time() * 1000)) < 300000,
              {"serverNow": j.get("serverNow"), "now": int(time.time() * 1000)})
        check("写 stepResetAt 墓碑", bool(tomb and tomb > 0), d.get("meta"))

        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"lab": "all", "stepId": "win-ipconfig"}, student)
        d2 = j.get("data") or {}
        tomb2 = (d2.get("meta") or {}).get("stepResetAt", {}).get("win-ipconfig")
        check("重复重置幂等且墓碑更新",
              code == 200 and d2.get("doneCount") == 1 and tomb2 and tomb2 >= tomb, d2.get("meta"))

        code, j = call("GET", "/api/lab/progress?lab=all", token=student)
        check("GET 刷新后仍未完成",
              code == 200 and not j.get("data", {}).get("done", {}).get("win-ipconfig"), j)
        check("GET progress 返回顶层 serverNow",
              isinstance(j.get("serverNow"), int) and abs(j["serverNow"] - int(time.time() * 1000)) < 300000,
              {"serverNow": j.get("serverNow"), "now": int(time.time() * 1000)})

        # P1：重置 -> 新完成 -> 旧页面晚到，必须保留新完成
        new_at = tomb2 + 2000
        code, j = call("PUT", "/api/lab/progress", {
            "lab": "all",
            "done": {"win-ipconfig": 1},
            "doneAt": {"win-ipconfig": new_at},
            "total": 67,
            "meta": {},
        }, student)
        check("墓碑后新完成可恢复",
              code == 200 and j.get("data", {}).get("done", {}).get("win-ipconfig") == 1, j)
        old_at = tomb2 - 1000
        code, j = call("PUT", "/api/lab/progress", {
            "lab": "all",
            "done": {"win-ipconfig": 1},
            "doneAt": {"win-ipconfig": old_at},
            "total": 67,
            "meta": {},
        }, student)
        d = j.get("data") or {}
        check("旧页面晚到不删除墓碑后新完成",
              code == 200 and d.get("done", {}).get("win-ipconfig") == 1 and
              d.get("doneAt", {}).get("win-ipconfig") == new_at,
              {"done": d.get("done"), "doneAt": d.get("doneAt"), "new_at": new_at})

        # 无进度记录也创建墓碑行
        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"lab": "all", "stepId": "win-ipconfig"}, empty_student)
        d = j.get("data") or {}
        check("无进度时创建墓碑行",
              code == 200 and d.get("doneCount") == 0 and
              bool((d.get("meta") or {}).get("stepResetAt", {}).get("win-ipconfig")), j)

        # 鉴权/400
        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"stepId": "win-ipconfig"}, student)
        check("缺少 lab → 400", code == 400, (code, j))
        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"lab": "nope", "stepId": "win-ipconfig"}, student)
        check("未知 lab → 400", code == 400 and j.get("error") == "未知的沙盒配置", (code, j))
        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"lab": "all", "stepId": "no-such-step"}, student)
        check("未知 step → 400", code == 400 and j.get("error") == "未知的任务步骤", (code, j))
        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"lab": "all", "stepId": "ch1-assess-connect"}, student)
        check("综合任务 → 400", code == 400 and j.get("error") == "综合任务请用 assess-reset", (code, j))
        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"lab": "plc", "stepId": "t1-output"}, student)
        check("PLC 不适用 → 400", code == 400 and j.get("error") == "综合任务请用 assess-reset", (code, j))
        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"lab": "all", "stepId": "win-ipconfig"}, TEACHER)
        check("教师 → 403", code == 403, (code, j))
        code, j = call("POST", "/api/lab/progress/step-reset",
                       {"lab": "all", "stepId": "win-ipconfig"})
        check("未登录 → 401", code == 401, (code, j))

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        for n in (NAME, EMPTY_NAME):
            call("DELETE", "/api/teacher/student/" + urllib.parse.quote(n), token=TEACHER)


if __name__ == "__main__":
    sys.exit(main())
