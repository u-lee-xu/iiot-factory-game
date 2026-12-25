# -*- coding: utf-8 -*-
"""期末考试开放控制（动态配置 + 开放班级 + 独立实操）回归测试。

自包含：临时服务副本 + 临时 DB + 临时 all.json fixture。
覆盖：
  - 默认来自 all.json：open=false、allowedClasses=['工网25C1']、steps 含 final-exam-practical；
  - 默认关闭时未登录/张三/班级学生均 denied；教师配置 open=true 后白名单姓名/学号/班级放行；
  - GET/PUT /api/lab/exam-access/config 鉴权、allowedClasses 校验、source/updatedAt；
  - 动态修改 open / allowedClasses / 白名单即时生效；
  - PUT /api/lab/progress：final-exam-practical 始终过滤；A/B 按 open/白名单/班级过滤；
  - 空白名单语义与 requireLogin；动态配置重启持久化。

用法：
  python3 tests/lab_exam_access_api.py
"""
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "exam-access-all.json"
STEP_A = "final-exam-lab"
STEP_P = "final-exam-practical"
NORMAL_STEP = "normal-step"
NORMAL_ASSESS = "normal-assess"
DEFAULT_STEPS = [STEP_A, "final-exam-lab-b", STEP_P]

NAME_ZHANG = "张三"
NAME_XU = "徐雯"
NAME_CLASS = "工网班级生"
NAME_OTHER = "其他学生"
NAME_EMPTY = "空白名单生"

BASE = ""
TEACHER = ""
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


def login(name, password="123456"):
    return call("POST", "/api/login", {"name": name, "password": password})


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def prepare_temp_app():
    tmp = Path(tempfile.mkdtemp(prefix="lab-exam-access-"))
    for f in ROOT.glob("*.js"):
        shutil.copy2(f, tmp / f.name)
    shutil.copy2(ROOT / "package.json", tmp / "package.json")
    shutil.copytree(ROOT / "routes", tmp / "routes")
    os.symlink(ROOT / "node_modules", tmp / "node_modules")
    (tmp / "data").mkdir()
    labs = tmp / "public" / "textbook" / "labs"
    labs.mkdir(parents=True)
    shutil.copy2(FIXTURE, labs / "all.json")
    if (ROOT / "public" / "teacher.html").exists():
        shutil.copy2(ROOT / "public" / "teacher.html", tmp / "public" / "teacher.html")
    return tmp


def start_server(tmp):
    port = free_port()
    env = os.environ.copy()
    env["PORT"] = str(port)
    log_path = tmp / ("server-%d.log" % port)
    log_f = open(log_path, "w", encoding="utf-8")
    proc = subprocess.Popen(["node", "server.js"], cwd=str(tmp), env=env,
                            stdout=log_f, stderr=subprocess.STDOUT, text=True)
    base = "http://127.0.0.1:%d" % port
    deadline = time.time() + 15
    while time.time() < deadline:
        if proc.poll() is not None:
            break
        try:
            urllib.request.urlopen(base + "/api/me", timeout=1)
            return proc, base, log_f, log_path
        except urllib.error.HTTPError:
            return proc, base, log_f, log_path
        except Exception:
            time.sleep(0.1)
    proc.terminate()
    try:
        proc.wait(timeout=3)
    except Exception:
        proc.kill()
    log_f.close()
    sys.stderr.write("临时服务启动失败：\n" + log_path.read_text(encoding="utf-8"))
    raise RuntimeError("server start failed")


def stop_server(proc, log_f):
    if proc is not None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
    if log_f is not None:
        log_f.close()


def get_access(token=None, raw_token=None):
    if raw_token is not None:
        req = urllib.request.Request(BASE + "/api/lab/exam-access", method="GET")
        req.add_header("Authorization", "Bearer " + raw_token)
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                return r.status, json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8")
            try:
                return e.code, json.loads(raw)
            except Exception:
                return e.code, {"raw": raw}
    return call("GET", "/api/lab/exam-access", token=token)


def get_config(token):
    return call("GET", "/api/lab/exam-access/config", token=token)


def put_config(token, body):
    return call("PUT", "/api/lab/exam-access/config", body, token)


def put_progress(token, payload):
    return call("PUT", "/api/lab/progress", payload, token)


def make_progress(now, exam_step, before_score=50):
    steps = [exam_step] if exam_step == STEP_P else [exam_step, STEP_P]
    done = {s: 1 for s in steps}
    done.update({NORMAL_STEP: 1, NORMAL_ASSESS: 1})
    done_at = {s: now for s in steps}
    done_at.update({NORMAL_STEP: now, NORMAL_ASSESS: now})
    scores = {s: before_score for s in steps}
    scores[NORMAL_ASSESS] = 80
    assess_items = {
        s: {"at": now, "score": before_score, "items": [
            {"id": "exam_ip", "ok": True}, {"id": "exam_ssh", "ok": True},
            {"id": "exam_backup", "ok": True}]} for s in steps
    }
    assess_items[NORMAL_ASSESS] = {
        "at": now, "score": 80, "items": [{"id": "normal_check", "ok": True}]}
    hints_used = {s: 1 for s in steps}
    hints_used[NORMAL_ASSESS] = 1
    assess_ms = {s: 60000 for s in steps}
    assess_ms[NORMAL_ASSESS] = 120000
    assess_touch = {s: now for s in steps}
    assess_touch[NORMAL_ASSESS] = now
    hints = {s: 1 for s in steps}
    hints[NORMAL_STEP] = 1
    return {
        "lab": "all",
        "done": done,
        "doneAt": done_at,
        "total": 5,
        "startedAt": now - 3000,
        "meta": {
            "scores": scores,
            "assessItems": assess_items,
            "hintsUsed": hints_used,
            "assessMs": assess_ms,
            "assessTouch": assess_touch,
            "hints": hints,
        },
    }


def assert_step_absent_api(data, step, label):
    done = data.get("done") or {}
    done_at = data.get("doneAt") or {}
    meta = data.get("meta") or {}
    ok = step not in done and step not in done_at and all(
        step not in (meta.get(k) or {}) for k in
        ("scores", "assessItems", "hintsUsed", "assessMs", "assessTouch", "hints"))
    check(label + "：响应中无 " + step, ok,
          {"done": done, "meta": meta})


def db_row(db_path, student):
    conn = sqlite3.connect(str(db_path), timeout=5)
    try:
        return conn.execute(
            "SELECT done_json, done_at_json, meta_json FROM lab_progress WHERE student=? AND lab='all'",
            (student,)).fetchone()
    finally:
        conn.close()


def main():
    global BASE, TEACHER
    tmp = prepare_temp_app()
    proc = log_f = None
    try:
        proc, BASE, log_f, log_path = start_server(tmp)
        db_path = tmp / "data" / "game.db"
        code, j = login("teacher", "admin123")
        TEACHER = j.get("token")
        check("教师登录成功", code == 200 and bool(TEACHER), (code, j))
        if not TEACHER:
            return 2
        defs = [
            {"name": NAME_ZHANG, "studentId": "2025001", "className": "考试班"},
            {"name": NAME_XU, "studentId": "2523161106", "className": "考试班"},
            {"name": NAME_CLASS, "studentId": "2025400", "className": "工网25C1"},
            {"name": NAME_OTHER, "studentId": "2025401", "className": "机电25D1"},
            {"name": NAME_EMPTY, "studentId": "2025402", "className": ""},
        ]
        code, j = call("POST", "/api/teacher/students", {"students": defs}, TEACHER)
        if not (code == 200 and j.get("ok")):
            print("创建测试学生失败:", code, j, file=sys.stderr)
            return 2
        tokens = {}
        for s in defs:
            code, j = login(s["name"])
            if not (code == 200 and j.get("ok")):
                print("登录测试学生失败:", s["name"], code, j, file=sys.stderr)
                return 2
            tokens[s["name"]] = j["token"]

        # 1. 默认来自 all.json：open=false、开放班级工网25C1、steps 含实操
        code, j = get_config(TEACHER)
        d = j.get("data") or {}
        check("默认配置读取 all.json（open=false/开关/列表/steps）",
              code == 200 and d.get("open") is False and d.get("requireLogin") is True and
              d.get("allowedClassesEnabled") is False and
              d.get("allowedStudentsEnabled") is True and
              d.get("allowedStudentIdsEnabled") is True and
              d.get("allowedClasses") == ["工网25C1"] and
              d.get("allowedStudents") == [NAME_ZHANG, NAME_XU] and
              d.get("allowedStudentIds") == ["2025001", "2523161106"] and
              d.get("steps") == DEFAULT_STEPS and d.get("source") == "default" and
              d.get("overridden") is False and d.get("updatedAt") == "", j)
        for label, tok in [("未登录", None), ("张三", tokens[NAME_ZHANG]),
                           ("工网班级生", tokens[NAME_CLASS]), ("其他学生", tokens[NAME_OTHER])]:
            code, j = get_access(tok)
            d = j.get("data") or {}
            check("默认关闭 %s：allowed=false steps=[]" % label,
                  code == 200 and d.get("open") is False and d.get("requireLogin") is True and
                  d.get("allowed") is False and d.get("steps") == [], j)

        # 2. config 鉴权 + 校验
        code, j = get_config(None)
        check("GET config 未登录 401", code == 401, (code, j))
        code, j = get_config(tokens[NAME_ZHANG])
        check("GET config 学生 403", code == 403, (code, j))
        code, j = put_config(None, {"open": True})
        check("PUT config 未登录 401", code == 401, (code, j))
        code, j = put_config(tokens[NAME_ZHANG], {"open": True})
        check("PUT config 学生 403", code == 403, (code, j))
        invalid = [
            ({"open": "true"}, "open 非布尔"),
            ({"requireLogin": 1}, "requireLogin 非布尔"),
            ({"allowedClasses": "工网25C1"}, "allowedClasses 非数组"),
            ({"allowedClasses": [123]}, "allowedClasses 项非字符串"),
            ({"allowedClasses": ["x" * 65]}, "allowedClasses 项超长"),
            ({"allowedClasses": ["工网25C1"] * 501}, "allowedClasses 超 500 项"),
            ({"allowedClasses": ["<script>"]}, "allowedClasses 危险字符"),
            ({"allowedClasses": ["=cmd"]}, "allowedClasses 公式前缀"),
            ({"allowedStudents": "张三"}, "allowedStudents 非数组"),
            ({"allowedStudentIds": 123}, "allowedStudentIds 非数组"),
            ({"steps": STEP_A}, "steps 非数组"),
            ({"steps": ["Bad Step!"]}, "steps 非法 id"),
        ]
        for body, label in invalid:
            code, j = put_config(TEACHER, body)
            check("PUT config 校验 %s → 400" % label,
                  code == 400 and j.get("ok") is False and bool(j.get("error")), (code, j))
        code, j = get_config(TEACHER)
        check("校验失败后默认配置未变",
              code == 200 and (j.get("data") or {}).get("source") == "default" and
              (j.get("data") or {}).get("open") is False, j)

        # 3. 一键开放（局部 PUT open=true，保留班级/名单/steps）与白名单优先判定
        code, j = put_config(TEACHER, {"open": True})
        d = j.get("data") or {}
        check("PUT config open=true 局部更新成功",
              code == 200 and d.get("open") is True and d.get("source") == "override" and
              d.get("overridden") is True and bool(d.get("updatedAt")) and
              d.get("allowedClasses") == ["工网25C1"] and d.get("steps") == DEFAULT_STEPS, j)
        # 默认配置：姓名/学号白名单非空 → 仅张三/徐雯可参加，同班“工网班级生”不因开放班级被放行
        for label, tok in [("张三", tokens[NAME_ZHANG]), ("徐雯", tokens[NAME_XU])]:
            code, j = get_access(tok)
            d = j.get("data") or {}
            check("开放后白名单 %s：allowed=true steps 含实操" % label,
                  code == 200 and d.get("open") is True and d.get("requireLogin") is True and
                  d.get("allowed") is True and d.get("steps") == DEFAULT_STEPS, j)
        for label, tok in [("未登录", None), ("同班非白名单工网班级生", tokens[NAME_CLASS]),
                           ("其他学生", tokens[NAME_OTHER])]:
            code, j = get_access(tok)
            d = j.get("data") or {}
            check("开放后 %s：allowed=false steps=[]（白名单优先）" % label,
                  code == 200 and d.get("open") is True and d.get("allowed") is False and
                  d.get("steps") == [], j)
        code, j = get_access(raw_token="bad-token")
        check("无效 token 按未登录处理",
              code == 200 and (j.get("data") or {}).get("allowed") is False and
              (j.get("data") or {}).get("steps") == [], j)

        # 生产同款配置：开放班级 工网25C1 + 仅张三（姓名/学号）白名单 → 同班其他学生仍被拒
        code, j = put_config(TEACHER, {
            "open": True, "requireLogin": True,
            "allowedClasses": ["工网25C1"],
            "allowedStudents": [NAME_ZHANG], "allowedStudentIds": ["2025001"],
        })
        check("PUT config 班级+单白名单保存成功",
              code == 200 and (j.get("data") or {}).get("open") is True and
              (j.get("data") or {}).get("allowedClasses") == ["工网25C1"] and
              (j.get("data") or {}).get("allowedStudents") == [NAME_ZHANG], j)
        code, j = get_access(tokens[NAME_ZHANG])
        check("班级+单白名单：白名单张三 allowed=true",
              code == 200 and (j.get("data") or {}).get("allowed") is True and
              (j.get("data") or {}).get("steps") == DEFAULT_STEPS, j)
        for label, tok in [("同班非白名单工网班级生", tokens[NAME_CLASS]),
                           ("班外其他学生", tokens[NAME_OTHER])]:
            code, j = get_access(tok)
            check("班级+单白名单：%s allowed=false" % label,
                  code == 200 and (j.get("data") or {}).get("allowed") is False and
                  (j.get("data") or {}).get("steps") == [], j)

        # 3b. 三条规则各自勾选开关：勾选才生效；生效规则 OR（无优先级）；未勾选忽略填写内容
        # 勾选 class + name，不勾选 id（即使填了学号）→ 工网25C1 整班 + 张三(考试班) 都可；徐雯/其他学生不可
        code, j = put_config(TEACHER, {
            "open": True, "requireLogin": True,
            "allowedClassesEnabled": True, "allowedStudentsEnabled": True, "allowedStudentIdsEnabled": False,
            "allowedClasses": ["工网25C1"], "allowedStudents": [NAME_ZHANG],
            "allowedStudentIds": ["2523161106"], "steps": DEFAULT_STEPS,
        })
        d = j.get("data") or {}
        check("班级+姓名勾选、学号未勾选保存成功",
              code == 200 and d.get("allowedClassesEnabled") is True and
              d.get("allowedStudentsEnabled") is True and d.get("allowedStudentIdsEnabled") is False and
              d.get("allowedStudentIds") == ["2523161106"], j)
        for label, tok in [("张三(姓名规则)", tokens[NAME_ZHANG]), ("工网班级生(整班规则)", tokens[NAME_CLASS])]:
            code, j = get_access(tok)
            check("勾选规则 OR：%s allowed=true" % label,
                  code == 200 and (j.get("data") or {}).get("allowed") is True and
                  (j.get("data") or {}).get("steps") == DEFAULT_STEPS, j)
        for label, tok in [("徐雯(仅未勾选学号命中)", tokens[NAME_XU]), ("其他学生", tokens[NAME_OTHER])]:
            code, j = get_access(tok)
            check("勾选规则 OR：%s allowed=false" % label,
                  code == 200 and (j.get("data") or {}).get("allowed") is False and
                  (j.get("data") or {}).get("steps") == [], j)
        # 三个都填但都不勾选 → 规则都不生效，所有已登录学生可参加（未登录仍拒绝）
        code, j = put_config(TEACHER, {
            "open": True, "requireLogin": True,
            "allowedClassesEnabled": False, "allowedStudentsEnabled": False, "allowedStudentIdsEnabled": False,
            "allowedClasses": ["工网25C1"], "allowedStudents": [NAME_ZHANG],
            "allowedStudentIds": ["2025001"], "steps": DEFAULT_STEPS,
        })
        check("三条规则全部取消勾选保存成功（内容保留）",
              code == 200 and (j.get("data") or {}).get("allowedClassesEnabled") is False and
              (j.get("data") or {}).get("allowedStudentsEnabled") is False and
              (j.get("data") or {}).get("allowedStudentIdsEnabled") is False and
              (j.get("data") or {}).get("allowedStudents") == [NAME_ZHANG], j)
        code, j = get_access(tokens[NAME_OTHER])
        check("全部未勾选：普通已登录学生 allowed=false（无生效规则学生无法参加）",
              code == 200 and (j.get("data") or {}).get("allowed") is False and
              (j.get("data") or {}).get("steps") == [], j)
        code, j = get_access()
        check("全部未勾选 + 必须登录：未登录 allowed=false",
              code == 200 and (j.get("data") or {}).get("allowed") is False and
              (j.get("data") or {}).get("steps") == [], j)
        # 勾选但内容为空：允许保存/开放，但该规则不生效、学生无法参加；开关非布尔仍 400
        code, j = put_config(TEACHER, {"allowedStudentIdsEnabled": True, "allowedStudentIds": []})
        d = j.get("data") or {}
        check("勾选学号但内容为空允许保存（open=true）",
              code == 200 and d.get("open") is True and
              d.get("allowedStudentIdsEnabled") is True and d.get("allowedStudentIds") == [] and
              d.get("allowedClassesEnabled") is False and d.get("allowedStudentsEnabled") is False, j)
        code, j = get_access(tokens[NAME_ZHANG])
        check("勾选但未填写内容：学生仍 allowed=false",
              code == 200 and (j.get("data") or {}).get("allowed") is False and
              (j.get("data") or {}).get("steps") == [], j)
        code, j = put_config(TEACHER, {"allowedClassesEnabled": "true"})
        check("PUT config 开关校验 班级开关非布尔 → 400",
              code == 400 and j.get("ok") is False and bool(j.get("error")), (code, j))
        # 恢复成生产同款：班级不勾选、姓名/学号勾选仅张三（后续 progress 测试继续用）
        code, j = put_config(TEACHER, {
            "open": True, "requireLogin": True,
            "allowedClassesEnabled": False, "allowedStudentsEnabled": True, "allowedStudentIdsEnabled": True,
            "allowedClasses": ["工网25C1"], "allowedStudents": [NAME_ZHANG],
            "allowedStudentIds": ["2025001"], "steps": DEFAULT_STEPS,
        })
        check("恢复生产同款配置（班级未勾选+张三名单）成功",
              code == 200 and (j.get("data") or {}).get("allowedClassesEnabled") is False and
              (j.get("data") or {}).get("allowedStudentsEnabled") is True, j)

        # 4. PUT progress：A/B 按权限，final-exam-practical 始终过滤
        now = int(time.time() * 1000)
        code, j = put_progress(tokens[NAME_OTHER], make_progress(now, STEP_A, 50))
        d = j.get("data") or {}
        filtered = j.get("filtered") or []
        check("非授权学生 A 卷 + 实操被过滤，普通步骤保留",
              code == 200 and STEP_A in filtered and STEP_P in filtered and
              d.get("done", {}).get(NORMAL_STEP) == 1 and
              (d.get("meta") or {}).get("scores", {}).get(NORMAL_ASSESS) == 80, j)
        assert_step_absent_api(d, STEP_A, "非授权学生 A 卷")
        assert_step_absent_api(d, STEP_P, "非授权学生实操")
        # saveLabProgress 为合并落盘（~500ms），等待后直接查磁盘
        time.sleep(0.65)
        row = db_row(db_path, NAME_OTHER)
        if row:
            done_json = json.loads(row[0] or "{}")
            meta_json = json.loads(row[2] or "{}")
            check("DB 非授权学生无 A 卷/实操进度",
                  STEP_A not in done_json and STEP_P not in done_json and
                  STEP_A not in (meta_json.get("scores") or {}) and
                  STEP_P not in (meta_json.get("scores") or {}), {"done": done_json, "meta": meta_json})
        else:
            check("DB 非授权学生无 A 卷/实操进度", False, "no row")

        code, j = put_progress(tokens[NAME_CLASS], make_progress(now + 1000, STEP_A, 45))
        d = j.get("data") or {}
        filtered = j.get("filtered") or []
        check("同班非白名单工网班级生 A 卷/实操均被过滤，普通步骤保留",
              code == 200 and STEP_A in filtered and STEP_P in filtered and
              STEP_A not in (d.get("done") or {}) and
              d.get("done", {}).get(NORMAL_STEP) == 1, j)
        assert_step_absent_api(d, STEP_A, "同班非白名单工网班级生 A 卷")
        assert_step_absent_api(d, STEP_P, "同班非白名单工网班级生实操")

        code, j = put_progress(tokens[NAME_ZHANG], make_progress(now + 1500, STEP_A, 44))
        d = j.get("data") or {}
        check("白名单张三 A 卷可保存（白名单优先于班级）",
              code == 200 and STEP_A not in (j.get("filtered") or []) and
              d.get("done", {}).get(STEP_A) == 1 and
              (d.get("meta") or {}).get("scores", {}).get(STEP_A) == 44, j)

        code, j = put_progress(tokens[NAME_ZHANG], make_progress(now + 2000, STEP_P, 50))
        d = j.get("data") or {}
        check("白名单张三 PUT 实操仍被过滤，普通步骤保留",
              code == 200 and STEP_P in (j.get("filtered") or []) and
              d.get("done", {}).get(NORMAL_STEP) == 1 and
              d.get("done", {}).get(NORMAL_ASSESS) == 1, j)
        assert_step_absent_api(d, STEP_P, "白名单张三实操")
        time.sleep(0.65)
        row = db_row(db_path, NAME_ZHANG)
        if row:
            m = json.loads(row[2] or "{}")
            check("DB 张三无 final-exam-practical 任何键",
                  all(STEP_P not in (m.get(k) or {}) for k in
                      ("scores", "assessItems", "hintsUsed", "assessMs", "assessTouch", "hints")), m)
        else:
            check("DB 张三无 final-exam-practical 任何键", False, "no row")

        # 5. 动态修改 allowedClasses / open 即时生效
        code, j = put_config(TEACHER, {
            "open": True, "requireLogin": True,
            "allowedClassesEnabled": True, "allowedStudentsEnabled": False, "allowedStudentIdsEnabled": False,
            "allowedClasses": ["机电25D1"], "allowedStudents": [], "allowedStudentIds": [],
            "steps": DEFAULT_STEPS,
        })
        d = j.get("data") or {}
        check("PUT config 修改 allowedClasses 成功",
              code == 200 and d.get("allowedClassesEnabled") is True and
              d.get("allowedClasses") == ["机电25D1"] and
              d.get("allowedStudents") == [] and d.get("allowedStudentIds") == [], j)
        code, j = get_access(tokens[NAME_OTHER])
        check("动态开放班级：机电25D1 学生 allowed=true",
              code == 200 and (j.get("data") or {}).get("allowed") is True and
              (j.get("data") or {}).get("steps") == DEFAULT_STEPS, j)
        code, j = get_access(tokens[NAME_CLASS])
        check("动态开放班级：原工网25C1 学生 allowed=false",
              code == 200 and (j.get("data") or {}).get("allowed") is False and
              (j.get("data") or {}).get("steps") == [], j)
        code, j = get_access(tokens[NAME_ZHANG])
        check("动态开放班级：白名单已清空后张三 allowed=false",
              code == 200 and (j.get("data") or {}).get("allowed") is False, j)
        code, j = put_progress(tokens[NAME_OTHER], make_progress(now + 3000, STEP_A, 48))
        d = j.get("data") or {}
        check("动态开放班级：机电25D1 学生 A 卷可保存",
              code == 200 and STEP_A not in (j.get("filtered") or []) and
              d.get("done", {}).get(STEP_A) == 1, j)

        code, j = put_config(TEACHER, {"open": False})
        d = j.get("data") or {}
        check("PUT config 一键关闭", code == 200 and d.get("open") is False, j)
        for label, tok in [("张三", tokens[NAME_ZHANG]), ("机电25D1 学生", tokens[NAME_OTHER])]:
            code, j = get_access(tok)
            check("关闭后 %s：allowed=false steps=[]" % label,
                  code == 200 and (j.get("data") or {}).get("open") is False and
                  (j.get("data") or {}).get("allowed") is False and
                  (j.get("data") or {}).get("steps") == [], j)
        code, j = put_progress(tokens[NAME_OTHER], make_progress(now + 4000, STEP_A, 49))
        d = j.get("data") or {}
        check("关闭后 PUT progress A 卷被过滤（不写入 49 分，保留此前 48 分）",
              code == 200 and STEP_A in (j.get("filtered") or []) and
              (d.get("meta") or {}).get("scores", {}).get(STEP_A) == 48, j)

        # 6. 空白名单语义 + requireLogin
        code, j = put_config(TEACHER, {
            "open": True, "requireLogin": True,
            "allowedClassesEnabled": False, "allowedStudentsEnabled": False, "allowedStudentIdsEnabled": False,
            "allowedClasses": [], "allowedStudents": [], "allowedStudentIds": [],
            "steps": DEFAULT_STEPS,
        })
        check("PUT config 清空全部白名单成功",
              code == 200 and (j.get("data") or {}).get("allowedClasses") == [] and
              (j.get("data") or {}).get("allowedStudents") == [] and
              (j.get("data") or {}).get("allowedClassesEnabled") is False and
              (j.get("data") or {}).get("allowedStudentsEnabled") is False and
              (j.get("data") or {}).get("allowedStudentIdsEnabled") is False, j)
        code, j = get_access()
        check("空白名单 + requireLogin=true：未登录 denied",
              code == 200 and (j.get("data") or {}).get("allowed") is False and
              (j.get("data") or {}).get("steps") == [], j)
        code, j = get_access(tokens[NAME_EMPTY])
        check("空白名单 + requireLogin=true：已登录学生 allowed=false（无生效规则无法参加）",
              code == 200 and (j.get("data") or {}).get("allowed") is False and
              (j.get("data") or {}).get("steps") == [], j)
        code, j = put_config(TEACHER, {"requireLogin": False})
        d = j.get("data") or {}
        check("PUT config 局部更新 requireLogin=false 保留其他字段",
              code == 200 and d.get("open") is True and d.get("requireLogin") is False and
              d.get("allowedClasses") == [] and d.get("steps") == DEFAULT_STEPS, j)
        code, j = get_access()
        check("空白名单 + requireLogin=false：未登录公开状态 allowed=true",
              code == 200 and (j.get("data") or {}).get("requireLogin") is False and
              (j.get("data") or {}).get("allowed") is True and
              (j.get("data") or {}).get("steps") == DEFAULT_STEPS, j)
        code, j = put_config(TEACHER, {"allowedClasses": ["工网25C1"], "allowedClassesEnabled": True})
        code, j = get_access()
        check("非空白名单 + requireLogin=false：未登录 denied",
              code == 200 and (j.get("data") or {}).get("allowed") is False, j)
        code, j = get_access(tokens[NAME_CLASS])
        check("非空白名单 + requireLogin=false：班级命中 allowed=true",
              code == 200 and (j.get("data") or {}).get("allowed") is True, j)
        code, j = get_access(tokens[NAME_ZHANG])
        check("非空白名单 + requireLogin=false：班外且非白名单 denied",
              code == 200 and (j.get("data") or {}).get("allowed") is False, j)

        # 7. 持久化：保存后重启仍保留
        final_cfg = {
            "open": True, "requireLogin": True,
            "allowedClassesEnabled": True, "allowedStudentsEnabled": False, "allowedStudentIdsEnabled": False,
            "allowedClasses": ["工网25C1"], "allowedStudents": [], "allowedStudentIds": [],
            "steps": DEFAULT_STEPS,
        }
        code, j = put_config(TEACHER, final_cfg)
        saved = j.get("data") or {}
        check("持久化前保存配置成功",
              code == 200 and saved.get("source") == "override" and
              saved.get("allowedClassesEnabled") is True and
              saved.get("allowedStudentsEnabled") is False and
              saved.get("allowedClasses") == ["工网25C1"] and bool(saved.get("updatedAt")), j)
        saved_at = saved.get("updatedAt")
        conn = sqlite3.connect(str(db_path), timeout=5)
        try:
            row = conn.execute("SELECT config_json FROM lab_exam_access WHERE id='all'").fetchone()
        finally:
            conn.close()
        db_cfg = json.loads(row[0]) if row else {}
        check("DB lab_exam_access 行写入 allowedClasses 与开关",
              bool(row) and db_cfg.get("allowedClasses") == ["工网25C1"] and
              db_cfg.get("allowedClassesEnabled") is True and
              db_cfg.get("allowedStudentsEnabled") is False, db_cfg)
        stop_server(proc, log_f)
        proc = log_f = None
        proc, BASE, log_f, log_path = start_server(tmp)
        code, j = get_config(TEACHER)
        d = j.get("data") or {}
        check("重启后 GET config 保留覆盖配置与开关",
              code == 200 and d.get("open") is True and d.get("source") == "override" and
              d.get("overridden") is True and d.get("allowedClasses") == ["工网25C1"] and
              d.get("allowedClassesEnabled") is True and d.get("allowedStudentsEnabled") is False and
              d.get("steps") == DEFAULT_STEPS and d.get("updatedAt") == saved_at, j)
        code, j = get_access(tokens[NAME_CLASS])
        check("重启后班级学生仍 allowed",
              code == 200 and (j.get("data") or {}).get("allowed") is True and
              (j.get("data") or {}).get("steps") == DEFAULT_STEPS, j)
        code, j = get_access(tokens[NAME_ZHANG])
        check("重启后非白名单且班外张三 denied",
              code == 200 and (j.get("data") or {}).get("allowed") is False, j)

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
