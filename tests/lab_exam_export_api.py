# -*- coding: utf-8 -*-
"""期末实操成绩导出 API 回归测试。

前置：
  - 平台服务运行在 SERVER（默认 http://127.0.0.1:3000），且 labs/all.json 含
    final-exam-lab（category=exam, taskGroups 4 组 16 checks, 权重合计 50）
  - 环境变量 TEACHER_TOKEN：教师 token（测试创建/删除学生 + 导出）
  - 测试用临时/测试库，不依赖生产库
用法：
  SERVER=http://127.0.0.1:3100 TEACHER_TOKEN=xxx python3 tests/lab_exam_export_api.py
"""
import csv
import io
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get("SERVER", "http://127.0.0.1:3000").rstrip("/")
TEACHER = os.environ.get("TEACHER_TOKEN", "").strip()
STAMP = str(int(time.time() * 1000))
FIXTURE = os.path.join(os.path.dirname(__file__), "fixtures", "final-exam-all.json")
STEP = "final-exam-lab"

passed, failed = [], []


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


def raw_get(path, token=None):
    req = urllib.request.Request(BASE + path, method="GET")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, dict(r.headers.items()), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers.items()), e.read()


def csv_rows(raw):
    text = raw.decode("utf-8-sig")
    return list(csv.reader(io.StringIO(text)))


def login(name):
    return call("POST", "/api/login", {"name": name, "password": "123456"})


def main():
    if not TEACHER:
        print("需要 TEACHER_TOKEN 环境变量", file=sys.stderr)
        return 2
    with open(FIXTURE, "r", encoding="utf-8") as f:
        fixture = json.load(f)
    exam = next(s for s in fixture["steps"] if s["id"] == STEP)
    checks = exam["checks"]
    task_groups = exam["taskGroups"]

    name_a = "考试甲_" + STAMP
    name_b = "考试乙_" + STAMP
    name_c = "考试丙_" + STAMP
    sid_a = "99" + STAMP[-8:] + "1"
    sid_b = "99" + STAMP[-8:] + "2"
    class_a = "考试班A_" + STAMP
    class_b = "考试班B_" + STAMP

    code, j = call("POST", "/api/teacher/students", {"students": [
        {"name": name_a, "studentId": sid_a, "className": class_a},
        {"name": name_b, "studentId": sid_b, "className": class_b},
        {"name": name_c, "studentId": "", "className": ""},
    ]}, TEACHER)
    if not (code == 200 and j.get("ok")):
        print("创建测试学生失败:", code, j, file=sys.stderr)
        return 2
    try:
        code, j = login(name_a)
        token_a = j.get("token")
        code_c, jc = login(name_c)
        token_c = jc.get("token")
        if not token_a or not token_c:
            print("登录测试学生失败", j, jc, file=sys.stderr)
            return 2
        now = int(time.time() * 1000)
        items = [{"id": c["id"], "ok": True} for c in checks]
        code, j = call("PUT", "/api/lab/progress", {
            "lab": "all",
            "done": {STEP: 1, "other-assess": 1},
            "doneAt": {STEP: now, "other-assess": now + 1},
            "total": 2,
            "startedAt": now - 3600000,
            "meta": {
                "scores": {STEP: 50, "other-assess": 90},
                "assessItems": {STEP: {"at": now, "score": 50, "items": items}},
                "assessMs": {STEP: 3600000}
            }
        }, token_a)
        if code != 200:
            print("提交甲进度失败", code, j, file=sys.stderr)
            return 2
        code, j = call("PUT", "/api/lab/progress", {
            "lab": "all",
            "done": {STEP: 1},
            "doneAt": {STEP: now + 2},
            "total": 2,
            "startedAt": now,
            "meta": {"scores": {STEP: 80}}   # 超过 50，应夹紧；无 items
        }, token_c)
        if code != 200:
            print("提交丙进度失败", code, j, file=sys.stderr)
            return 2

        # 权限 / 校验
        code, j = call("GET", "/api/lab/exam-export.csv?step=" + STEP)
        check("匿名 → 401", code == 401, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=" + STEP, token=token_a)
        check("学生 → 403", code == 403, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv", token=TEACHER)
        check("缺少 step → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=bad!", token=TEACHER)
        check("非法 step → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=no-such-step", token=TEACHER)
        check("不存在 step → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=other-assess", token=TEACHER)
        check("非考试步骤 → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=" + STEP + "&lab=plc", token=TEACHER)
        check("lab=plc → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=" + STEP + "&scope=bad", token=TEACHER)
        check("非法 scope → 400", code == 400, (code, j))

        # 主表
        status, headers, raw = raw_get("/api/lab/exam-export.csv?step=" + STEP, token=TEACHER)
        check("主表教师 200", status == 200, status)
        check("主表 BOM", raw.startswith(b"\xef\xbb\xbf"), raw[:8])
        check("主表 CRLF", b"\r\n" in raw, raw[:120])
        check("主表 Content-Type", "text/csv" in headers.get("Content-Type", ""), headers.get("Content-Type"))
        check("主表 Cache-Control no-store", "no-store" in headers.get("Cache-Control", ""), headers.get("Cache-Control"))
        cd = headers.get("Content-Disposition", "")
        check("主表文件名", re.search(r'filename="final-exam-final-exam-lab-\d{8}\.csv"', cd), cd)
        rows = csv_rows(raw)
        expected_head = ["姓名", "学号", "班级", "是否提交", "总分（满分50）",
                         "任务一得分（4）", "任务二得分（12）", "任务三得分（12）", "任务四得分（22）",
                         "提交时间", "最近更新", "用时（分钟）"]
        check("主表表头", rows and rows[0] == expected_head, rows[0] if rows else None)
        by_name = {r[0]: r for r in rows[1:]}
        check("主表 scope=all 包含 3 人", len(by_name) == 3, list(by_name.keys()))
        a = by_name.get(name_a) or []
        b = by_name.get(name_b) or []
        c = by_name.get(name_c) or []
        check("甲：提交/总分/四任务/用时",
              len(a) == 12 and a[3] == "是" and a[4] == "50" and a[5:9] == ["4", "12", "12", "22"] and
              bool(re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$", a[9])) and a[10] != "" and a[11] == "60.0", a)
        check("乙：未提交留空", len(b) == 12 and b[3] == "否" and b[4:12] == [""] * 8, b)
        check("丙：仅分数提交、夹紧 50、任务分留空",
              len(c) == 12 and c[3] == "是" and c[4] == "50" and c[5:9] == [""] * 4 and c[9] != "" and c[11] == "", c)

        # class / scope
        status, _, raw_a = raw_get("/api/lab/exam-export.csv?step=" + STEP + "&class=" + urllib.parse.quote(class_a), token=TEACHER)
        ra = csv_rows(raw_a)
        check("class 精确过滤", status == 200 and len(ra) == 2 and ra[1][0] == name_a, ra)
        status, _, raw_c = raw_get("/api/lab/exam-export.csv?step=" + STEP + "&class=" + urllib.parse.quote("未分班"), token=TEACHER)
        rc = csv_rows(raw_c)
        check("class=未分班", status == 200 and len(rc) == 2 and rc[1][0] == name_c, rc)
        status, _, raw_sub = raw_get("/api/lab/exam-export.csv?step=" + STEP + "&scope=submitted", token=TEACHER)
        rs = csv_rows(raw_sub)
        check("scope=submitted 排除未提交", status == 200 and len(rs) == 3 and name_b not in [r[0] for r in rs[1:]], rs)

        # 分项明细
        status, headers2, raw2 = raw_get("/api/lab/exam-export-checks.csv?step=" + STEP, token=TEACHER)
        check("明细教师 200", status == 200, status)
        check("明细 BOM/CRLF", raw2.startswith(b"\xef\xbb\xbf") and b"\r\n" in raw2, raw2[:8])
        check("明细文件名", re.search(r'filename="final-exam-final-exam-lab-checks-\d{8}\.csv"', headers2.get("Content-Disposition", "")), headers2.get("Content-Disposition"))
        rows2 = csv_rows(raw2)
        head2 = ["姓名", "学号", "班级", "任务分组", "评分点ID", "评分点", "分值", "是否达成", "得分", "提交时间", "总分（满分50）"]
        check("明细表头", rows2 and rows2[0] == head2, rows2[0] if rows2 else None)
        a_rows = [r for r in rows2[1:] if r and r[0] == name_a]
        c_rows = [r for r in rows2[1:] if r and r[0] == name_c]
        b_rows = [r for r in rows2[1:] if r and r[0] == name_b]
        check("明细默认 submitted：甲 16 行、丙 16 行、乙 0 行",
              len(a_rows) == 16 and len(c_rows) == 16 and len(b_rows) == 0,
              (len(a_rows), len(c_rows), len(b_rows)))
        formula = next((r for r in a_rows if r[4] == "win_ping"), None)
        check("明细公式注入转义", formula and formula[5] == "'=公式检查" and formula[7] == "是" and formula[8] == "2" and formula[10] == "50", formula)
        check("明细任务分组/分值", formula and formula[3] == "任务一" and formula[6] == "2", formula)
        check("明细丙无分项记录留空", all(r[7] == "" and r[8] == "" for r in c_rows) and all(r[10] == "50" for r in c_rows), c_rows[:1])
        status, _, raw2all = raw_get("/api/lab/exam-export-checks.csv?step=" + STEP + "&scope=all", token=TEACHER)
        rows2all = csv_rows(raw2all)
        check("明细 scope=all 包含乙 16 行", status == 200 and len([r for r in rows2all[1:] if r and r[0] == name_b]) == 16, len(rows2all))

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        for n in (name_a, name_b, name_c):
            call("DELETE", "/api/teacher/student/" + urllib.parse.quote(n), token=TEACHER)


if __name__ == "__main__":
    sys.exit(main())
