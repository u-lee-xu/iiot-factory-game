# -*- coding: utf-8 -*-
"""期末考试开放控制（教师后台动态配置）回归测试。

自包含：自动创建临时服务副本 + 临时 DB + 临时 all.json fixture。
覆盖：
  - 默认回退 all.json 顶层 examAccess（张三/徐雯 allowed，其他/未登录 denied）；
  - GET /api/lab/exam-access 未登录 / 无效 token / 张三 / 徐雯 / 其他；
  - GET/PUT /api/lab/exam-access/config 鉴权与校验错误；
  - PUT open=false：张三也被过滤且 PUT progress 过滤；
  - 动态白名单（姓名命中 / 学号命中）即时生效；空白名单语义；
  - 动态配置持久化（临时 DB 重启后保留）；
  - teacher.html Playwright 加载 / 保存 / 刷新；
  - 未登录 PUT 401、教师 PUT 403、普通步骤不受影响。

用法：
  python3 tests/lab_exam_access_api.py
"""
import csv
import io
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
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "exam-access-all.json"
STEP = "final-exam-lab"
STEP_B = "final-exam-lab-b"
NORMAL_STEP = "normal-step"
NORMAL_ASSESS = "normal-assess"
DEFAULT_STEPS = [STEP, STEP_B]

NAME_ZHANG = "张三"
NAME_XU = "徐雯"
NAME_OTHER = "其他学生"
NAME_WHITELIST = "白名单姓名"
NAME_BY_ID = "学号白名单生"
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


def call(method, path, body=None, token=None, raw_body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    if raw_body is not None:
        data = raw_body
    req = urllib.request.Request(BASE + path, data=data, method=method)
    if body is not None or raw_body is not None:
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
    return list(csv.reader(io.StringIO(raw.decode("utf-8-sig"))))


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
    public = tmp / "public"
    labs = public / "textbook" / "labs"
    labs.mkdir(parents=True)
    shutil.copy2(FIXTURE, labs / "all.json")
    if (ROOT / "public" / "teacher.html").exists():
        shutil.copy2(ROOT / "public" / "teacher.html", public / "teacher.html")
    return tmp


def start_server(tmp):
    port = free_port()
    env = os.environ.copy()
    env["PORT"] = str(port)
    log_path = tmp / ("server-%d.log" % port)
    log_f = open(log_path, "w", encoding="utf-8")
    proc = subprocess.Popen(
        ["node", "server.js"], cwd=str(tmp), env=env,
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


def put_progress(token, payload):
    return call("PUT", "/api/lab/progress", payload, token)


def fetch_db_row(db_path, student, lab="all"):
    conn = sqlite3.connect(str(db_path), timeout=5)
    try:
        cur = conn.execute(
            "SELECT done_json, done_at_json, meta_json FROM lab_progress WHERE student = ? AND lab = ?",
            (student, lab))
        return cur.fetchone()
    finally:
        conn.close()


def assert_exam_absent_in_api(data, label):
    done = data.get("done") or {}
    done_at = data.get("doneAt") or {}
    meta = data.get("meta") or {}
    check(label + "：done 无 exam step", STEP not in done, done)
    check(label + "：doneAt 无 exam step", STEP not in done_at, done_at)
    for k in ("scores", "assessItems", "hintsUsed", "assessMs", "assessTouch", "hints"):
        m = meta.get(k) or {}
        check(label + "：meta.%s 无 exam step" % k, STEP not in m, m)


def assert_db_exam_absent(db_path, student, label):
    row = fetch_db_row(db_path, student)
    check(label + "：临时 DB 存在进度行", bool(row), row)
    if not row:
        return
    done_json = json.loads(row[0] or "{}")
    done_at_json = json.loads(row[1] or "{}")
    meta_json = json.loads(row[2] or "{}")
    db_clean = (
        STEP not in done_json and STEP not in done_at_json and
        all(STEP not in (meta_json.get(k) or {})
            for k in ("scores", "assessItems", "hintsUsed", "assessMs", "assessTouch", "hints"))
    )
    check(label + "：DB 查不到 exam done/成绩/分项", db_clean,
          {"done": done_json, "meta": meta_json})


def get_exam_access(token=None, raw_token=None):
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


def make_progress_payload(now, score=50, items_ok=True, include_normal=True):
    exam_items = [{"id": "exam_ip", "ok": True}, {"id": "exam_ssh", "ok": True},
                  {"id": "exam_backup", "ok": bool(items_ok)}]
    done = {STEP: 1}
    done_at = {STEP: now}
    meta = {
        "scores": {STEP: score},
        "assessItems": {STEP: {"at": now, "score": score, "items": exam_items}},
        "hintsUsed": {STEP: 1},
        "assessMs": {STEP: 60000},
        "assessTouch": {STEP: now},
        "hints": {STEP: 1},
    }
    if include_normal:
        done[NORMAL_STEP] = 1
        done[NORMAL_ASSESS] = 1
        done_at[NORMAL_STEP] = now
        done_at[NORMAL_ASSESS] = now
        meta["scores"][NORMAL_ASSESS] = 80
        meta["assessItems"][NORMAL_ASSESS] = {
            "at": now, "score": 80, "items": [{"id": "normal_check", "ok": True}]}
        meta["hintsUsed"][NORMAL_ASSESS] = 1
        meta["assessMs"][NORMAL_ASSESS] = 120000
        meta["assessTouch"][NORMAL_ASSESS] = now
        meta["hints"][NORMAL_STEP] = 1
    return {
        "lab": "all",
        "done": done,
        "doneAt": done_at,
        "total": 3,
        "startedAt": now - 5000,
        "meta": meta,
    }


def run_teacher_ui_test(teacher_token):
    try:
        from playwright.sync_api import sync_playwright
    except Exception as e:
        print("SKIP  teacher.html Playwright（未安装 playwright：%s）" % e)
        return
    chrome = os.environ.get(
        "CHROME", "/home/lee/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome")
    exe = chrome if os.path.exists(chrome) else None

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True, executable_path=exe, args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        page_errors = []
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.add_init_script(
            "sessionStorage.setItem('token', %s); sessionStorage.setItem('role', 'teacher');"
            % json.dumps(teacher_token))
        page.goto(BASE + "/textbook/admin")
        page.wait_for_selector("#examAccessStatus")
        page.wait_for_function(
            "() => document.getElementById('examAccessStudents').value.length > 0")
        check("教师页 UI：初始加载配置",
              page.is_checked("#examAccessOpen") and
              page.is_checked("#examAccessRequireLogin") and
              "白名单姓名" in page.input_value("#examAccessStudents") and
              "2025300" in page.input_value("#examAccessStudentIds") and
              "已开放" in page.inner_text("#examAccessStatus"), page.inner_text("#examAccessStatus"))

        page.uncheck("#examAccessOpen")
        page.fill("#examAccessStudents", "张三\n徐雯")
        page.fill("#examAccessStudentIds", "2025001, 2523161106")
        with page.expect_response(
                lambda r: r.url.endswith("/api/lab/exam-access/config") and
                r.request.method == "PUT", timeout=10000) as resp_info:
            page.click("#examAccessSaveBtn")
        saved = resp_info.value.json()
        check("教师页 UI：保存调用 PUT 成功",
              saved.get("ok") and saved.get("data", {}).get("open") is False and
              saved.get("data", {}).get("allowedStudents") == ["张三", "徐雯"] and
              saved.get("data", {}).get("allowedStudentIds") == ["2025001", "2523161106"],
              saved)
        page.wait_for_function(
            "() => document.getElementById('examAccessStatus').innerText.includes('已关闭')")
        check("教师页 UI：保存后状态刷新为已关闭",
              not page.is_checked("#examAccessOpen") and
              "已关闭" in page.inner_text("#examAccessStatus"), page.inner_text("#examAccessStatus"))

        page.reload()
        page.wait_for_selector("#examAccessStatus")
        page.wait_for_function(
            "() => document.getElementById('examAccessStudents').value.length > 0")
        students_text = page.input_value("#examAccessStudents")
        ids_text = page.input_value("#examAccessStudentIds")
        check("教师页 UI：刷新后回显已保存配置",
              not page.is_checked("#examAccessOpen") and
              [x.strip() for x in students_text.splitlines() if x.strip()] == ["张三", "徐雯"] and
              [x.strip() for x in ids_text.splitlines() if x.strip()] == ["2025001", "2523161106"],
              {"open": page.is_checked("#examAccessOpen"),
               "students": students_text, "ids": ids_text})
        check("教师页 UI：无 JS 运行时错误", not page_errors, page_errors)
        browser.close()


def main():
    global BASE, TEACHER
    tmp = prepare_temp_app()
    proc = None
    log_f = None
    try:
        proc, BASE, log_f, log_path = start_server(tmp)
        db_path = tmp / "data" / "game.db"

        code, j = login("teacher", "admin123")
        TEACHER = j.get("token")
        check("教师登录成功", code == 200 and bool(TEACHER), (code, j))
        if not TEACHER:
            return 2

        student_defs = [
            {"name": NAME_ZHANG, "studentId": "2025001", "className": "考试班"},
            {"name": NAME_XU, "studentId": "2523161106", "className": "考试班"},
            {"name": NAME_OTHER, "studentId": "2025309", "className": "考试班"},
            {"name": NAME_WHITELIST, "studentId": "2025301", "className": "考试班"},
            {"name": NAME_BY_ID, "studentId": "2025300", "className": "考试班"},
            {"name": NAME_EMPTY, "studentId": "2025310", "className": "考试班"},
        ]
        code, j = call("POST", "/api/teacher/students",
                       {"students": student_defs}, TEACHER)
        if not (code == 200 and j.get("ok")):
            print("创建测试学生失败:", code, j, file=sys.stderr)
            return 2

        tokens = {}
        for s in student_defs:
            code, j = login(s["name"])
            if not (code == 200 and j.get("ok")):
                print("登录测试学生失败:", s["name"], code, j, file=sys.stderr)
                return 2
            tokens[s["name"]] = j["token"]

        # ===== 1. 默认回退 all.json：张三/徐雯 allowed，其他/未登录 denied =====
        code, j = get_exam_access()
        d = j.get("data") or {}
        check("默认未登录：GET exam-access allowed=false steps=[]",
              code == 200 and j.get("ok") and d.get("open") is True and
              d.get("requireLogin") is True and d.get("allowed") is False and
              d.get("steps") == [], j)
        code, j = get_exam_access(raw_token="invalid-token-xxx")
        d = j.get("data") or {}
        check("默认无效 token：按未登录处理",
              code == 200 and d.get("allowed") is False and d.get("steps") == [], j)
        for n in (NAME_ZHANG, NAME_XU):
            code, j = get_exam_access(tokens[n])
            d = j.get("data") or {}
            check("默认白名单 %s：allowed=true steps=A/B" % n,
                  code == 200 and d.get("allowed") is True and d.get("steps") == DEFAULT_STEPS, j)
        code, j = get_exam_access(tokens[NAME_OTHER])
        d = j.get("data") or {}
        check("默认非白名单学生：allowed=false steps=[]",
              code == 200 and d.get("allowed") is False and d.get("steps") == [], j)
        code, j = get_exam_access(TEACHER)
        d = j.get("data") or {}
        check("教师 token 访问公开状态：不作为学生放行",
              code == 200 and d.get("allowed") is False and d.get("steps") == [], j)

        # ===== 2. config 接口鉴权 / 默认值 / 校验 =====
        code, j = get_config(None)
        check("GET config 未登录 → 401", code == 401, (code, j))
        code, j = get_config(tokens[NAME_ZHANG])
        check("GET config 学生 → 403", code == 403, (code, j))
        code, j = put_config(None, {"open": True})
        check("PUT config 未登录 → 401", code == 401, (code, j))
        code, j = put_config(tokens[NAME_ZHANG], {"open": True})
        check("PUT config 学生 → 403", code == 403, (code, j))
        code, j = get_config(TEACHER)
        d = j.get("data") or {}
        check("GET config 教师返回完整默认配置",
              code == 200 and d.get("open") is True and d.get("requireLogin") is True and
              d.get("allowedStudents") == [NAME_ZHANG, NAME_XU] and
              d.get("allowedStudentIds") == ["2025001", "2523161106"] and
              d.get("steps") == DEFAULT_STEPS and d.get("source") == "default" and
              d.get("overridden") is False and d.get("updatedAt") == "", j)

        invalid_bodies = [
            ({"open": "true"}, "open 非布尔"),
            ({"requireLogin": 1}, "requireLogin 非布尔"),
            ({"allowedStudents": "张三"}, "allowedStudents 非数组"),
            ({"allowedStudentIds": 123}, "allowedStudentIds 非数组"),
            ({"allowedStudents": [123]}, "白名单项非字符串"),
            ({"allowedStudents": ["a" * 65]}, "白名单项超长"),
            ({"allowedStudentIds": ["1"] * 501}, "白名单超过 500 项"),
            ({"allowedStudents": ["<script>"]}, "白名单危险字符"),
            ({"allowedStudents": ["=cmd"]}, "白名单公式前缀"),
            ({"steps": STEP}, "steps 非数组"),
            ({"steps": ["Bad Step!"]}, "steps 非法 id"),
        ]
        for body, label in invalid_bodies:
            code, j = put_config(TEACHER, body)
            check("PUT config 校验：%s → 400" % label,
                  code == 400 and j.get("ok") is False and bool(j.get("error")), (code, j))
        code, j = get_config(TEACHER)
        check("校验失败后配置保持默认不变",
              code == 200 and (j.get("data") or {}).get("source") == "default" and
              (j.get("data") or {}).get("allowedStudents") == [NAME_ZHANG, NAME_XU], j)

        # ===== 3. 默认进度拦截 / 白名单写入 / 导出 =====
        now = int(time.time() * 1000)
        code, j = put_progress(None, make_progress_payload(now))
        check("未登录 PUT progress → 401", code == 401, (code, j))
        code, j = put_progress(TEACHER, make_progress_payload(now))
        check("教师 PUT progress → 403", code == 403, (code, j))

        code, j = put_progress(tokens[NAME_OTHER], make_progress_payload(now + 1000))
        resp_data = j.get("data") or {}
        check("默认非白名单：PUT 静默过滤 exam step 且普通步骤保留",
              code == 200 and j.get("ok") and STEP in (j.get("filtered") or []) and
              resp_data.get("done", {}).get(NORMAL_STEP) == 1 and
              resp_data.get("done", {}).get(NORMAL_ASSESS) == 1 and
              (resp_data.get("meta") or {}).get("scores", {}).get(NORMAL_ASSESS) == 80, j)
        assert_exam_absent_in_api(resp_data, "默认非白名单 PUT 响应")
        assert_db_exam_absent(db_path, NAME_OTHER, "默认非白名单")

        now2 = now + 2000
        code, j = put_progress(tokens[NAME_XU], make_progress_payload(now2, score=50))
        d = j.get("data") or {}
        check("默认白名单徐雯：PUT 保存 exam step 成功",
              code == 200 and not (j.get("filtered") or []) and
              d.get("done", {}).get(STEP) == 1 and
              (d.get("meta") or {}).get("scores", {}).get(STEP) == 50 and
              (d.get("meta") or {}).get("assessItems", {}).get(STEP, {}).get("score") == 50, j)

        qstep = urllib.parse.quote(STEP)
        status, _, raw = raw_get("/api/lab/exam-export.csv?step=" + qstep, token=TEACHER)
        rows = csv_rows(raw)
        by_name = {r[0]: r for r in rows[1:]} if rows else {}
        r_xu = by_name.get(NAME_XU) or []
        r_other = by_name.get(NAME_OTHER) or []
        check("默认导出：徐雯已提交 50 分",
              status == 200 and len(r_xu) >= 5 and r_xu[3] == "是" and r_xu[4] == "50", r_xu)
        check("默认导出：非白名单未提交",
              status == 200 and len(r_other) >= 5 and r_other[3] == "否" and r_other[4] == "",
              r_other)

        # ===== 4. 后台关闭考试：张三也 denied 且进度被过滤 =====
        code, j = put_config(TEACHER, {
            "open": False,
            "requireLogin": True,
            "allowedStudents": [NAME_ZHANG, NAME_XU],
            "allowedStudentIds": ["2025001", "2523161106"],
            "steps": DEFAULT_STEPS,
        })
        d = j.get("data") or {}
        check("PUT config open=false 成功且返回覆盖配置",
              code == 200 and d.get("open") is False and d.get("source") == "override" and
              d.get("overridden") is True and bool(d.get("updatedAt")) and
              d.get("steps") == DEFAULT_STEPS, j)
        for label, tok in [("未登录", None), ("张三", tokens[NAME_ZHANG]),
                           ("徐雯", tokens[NAME_XU]), ("其他", tokens[NAME_OTHER])]:
            code, j = get_exam_access(tok)
            d = j.get("data") or {}
            check("open=false 时 %s：allowed=false steps=[]" % label,
                  code == 200 and d.get("open") is False and d.get("allowed") is False and
                  d.get("steps") == [], j)

        now3 = now + 3000
        payload = make_progress_payload(now3, score=50, include_normal=False)
        payload["done"][NORMAL_STEP] = 1
        payload["doneAt"][NORMAL_STEP] = now3
        code, j = put_progress(tokens[NAME_ZHANG], payload)
        d = j.get("data") or {}
        check("open=false：张三 PUT exam 被静默过滤（返回 filtered），普通步骤保留",
              code == 200 and j.get("ok") and STEP in (j.get("filtered") or []) and
              d.get("done", {}).get(NORMAL_STEP) == 1, j)
        assert_exam_absent_in_api(d, "open=false 张三 PUT 响应")
        code, j = call("GET", "/api/lab/progress?lab=all", token=tokens[NAME_ZHANG])
        assert_exam_absent_in_api(j.get("data") or {}, "open=false 张三 GET progress")
        assert_db_exam_absent(db_path, NAME_ZHANG, "open=false 张三")

        # ===== 5. 动态改白名单：姓名命中 / 学号命中即时生效 =====
        code, j = put_config(TEACHER, {
            "open": True,
            "requireLogin": True,
            "allowedStudents": [NAME_WHITELIST],
            "allowedStudentIds": ["2025300"],
        })
        d = j.get("data") or {}
        check("PUT config 改白名单成功（steps 缺省保留 A/B）",
              code == 200 and d.get("open") is True and
              d.get("allowedStudents") == [NAME_WHITELIST] and
              d.get("allowedStudentIds") == ["2025300"] and
              d.get("steps") == DEFAULT_STEPS, j)
        code, j = get_exam_access(tokens[NAME_WHITELIST])
        check("动态白名单：姓名命中 allowed=true",
              code == 200 and (j.get("data") or {}).get("allowed") is True and
              (j.get("data") or {}).get("steps") == DEFAULT_STEPS, j)
        code, j = get_exam_access(tokens[NAME_BY_ID])
        check("动态白名单：学号命中 allowed=true",
              code == 200 and (j.get("data") or {}).get("allowed") is True and
              (j.get("data") or {}).get("steps") == DEFAULT_STEPS, j)
        for label, tok in [("张三", tokens[NAME_ZHANG]), ("其他", tokens[NAME_OTHER])]:
            code, j = get_exam_access(tok)
            check("动态白名单外 %s：allowed=false steps=[]" % label,
                  code == 200 and (j.get("data") or {}).get("allowed") is False and
                  (j.get("data") or {}).get("steps") == [], j)

        now4 = now + 4000
        code, j = put_progress(tokens[NAME_WHITELIST], make_progress_payload(now4, score=50))
        d = j.get("data") or {}
        check("动态姓名白名单：PUT exam 成功",
              code == 200 and not (j.get("filtered") or []) and
              d.get("done", {}).get(STEP) == 1 and
              (d.get("meta") or {}).get("scores", {}).get(STEP) == 50, j)
        now5 = now + 5000
        code, j = put_progress(tokens[NAME_BY_ID], make_progress_payload(now5, score=40, include_normal=False))
        d = j.get("data") or {}
        check("动态学号白名单：PUT exam 成功",
              code == 200 and not (j.get("filtered") or []) and
              d.get("done", {}).get(STEP) == 1 and
              (d.get("meta") or {}).get("scores", {}).get(STEP) == 40, j)
        now6 = now + 6000
        code, j = put_progress(tokens[NAME_ZHANG], make_progress_payload(now6, score=50,
                                                                        include_normal=False))
        d = j.get("data") or {}
        check("动态白名单外张三：PUT exam 被过滤",
              code == 200 and STEP in (j.get("filtered") or []), j)
        assert_exam_absent_in_api(d, "动态白名单外张三 PUT 响应")

        status, _, raw = raw_get("/api/lab/exam-export.csv?step=" + qstep, token=TEACHER)
        by_name = {r[0]: r for r in csv_rows(raw)[1:]}
        r_w = by_name.get(NAME_WHITELIST) or []
        r_id = by_name.get(NAME_BY_ID) or []
        check("动态白名单导出：姓名白名单 50 分",
              status == 200 and len(r_w) >= 5 and r_w[3] == "是" and r_w[4] == "50", r_w)
        check("动态白名单导出：学号白名单 40 分",
              status == 200 and len(r_id) >= 5 and r_id[3] == "是" and r_id[4] == "40", r_id)

        # ===== 6. 空白名单语义 + requireLogin =====
        code, j = put_config(TEACHER, {
            "open": True,
            "requireLogin": True,
            "allowedStudents": [],
            "allowedStudentIds": [],
            "steps": DEFAULT_STEPS,
        })
        d = j.get("data") or {}
        check("PUT config 空白名单成功",
              code == 200 and d.get("open") is True and d.get("requireLogin") is True and
              d.get("allowedStudents") == [] and d.get("allowedStudentIds") == [], j)
        code, j = get_exam_access()
        d = j.get("data") or {}
        check("空白名单 + requireLogin=true：未登录 denied",
              code == 200 and d.get("allowed") is False and d.get("steps") == [], j)
        code, j = get_exam_access(tokens[NAME_EMPTY])
        d = j.get("data") or {}
        check("空白名单 + requireLogin=true：已登录学生 allowed",
              code == 200 and d.get("allowed") is True and d.get("steps") == DEFAULT_STEPS, j)
        now7 = now + 7000
        code, j = put_progress(tokens[NAME_EMPTY], make_progress_payload(now7, score=35))
        d = j.get("data") or {}
        check("空白名单：已登录学生 PUT exam 成功",
              code == 200 and not (j.get("filtered") or []) and
              d.get("done", {}).get(STEP) == 1 and
              (d.get("meta") or {}).get("scores", {}).get(STEP) == 35, j)

        code, j = put_config(TEACHER, {"requireLogin": False})
        d = j.get("data") or {}
        check("PUT config 局部更新 requireLogin=false（保留 open/名单）",
              code == 200 and d.get("open") is True and d.get("requireLogin") is False and
              d.get("allowedStudents") == [] and d.get("allowedStudentIds") == [], j)
        code, j = get_exam_access()
        d = j.get("data") or {}
        check("空白名单 + requireLogin=false：未登录公开状态 allowed=true",
              code == 200 and d.get("requireLogin") is False and d.get("allowed") is True and
              d.get("steps") == DEFAULT_STEPS, j)
        code, j = get_exam_access(tokens[NAME_EMPTY])
        check("空白名单 + requireLogin=false：已登录学生仍 allowed",
              code == 200 and (j.get("data") or {}).get("allowed") is True, j)

        code, j = put_config(TEACHER, {
            "allowedStudents": [NAME_WHITELIST],
            "allowedStudentIds": [],
        })
        d = j.get("data") or {}
        code, j = get_exam_access()
        d = j.get("data") or {}
        check("非空白名单 + requireLogin=false：未登录仍 denied",
              code == 200 and d.get("allowed") is False and d.get("steps") == [], j)
        code, j = get_exam_access(tokens[NAME_ZHANG])
        check("非空白名单 + requireLogin=false：名单外学生 denied",
              code == 200 and (j.get("data") or {}).get("allowed") is False, j)

        # ===== 7. 持久化：保存后重启服务仍保留并即时生效 =====
        final_cfg = {
            "open": True,
            "requireLogin": True,
            "allowedStudents": [NAME_WHITELIST],
            "allowedStudentIds": ["2025300"],
            "steps": DEFAULT_STEPS,
        }
        code, j = put_config(TEACHER, final_cfg)
        saved_cfg = j.get("data") or {}
        check("持久化前保存配置成功",
              code == 200 and saved_cfg.get("overridden") is True and
              saved_cfg.get("allowedStudents") == [NAME_WHITELIST] and
              saved_cfg.get("allowedStudentIds") == ["2025300"], j)
        saved_at = saved_cfg.get("updatedAt")

        conn = sqlite3.connect(str(db_path), timeout=5)
        try:
            row = conn.execute(
                "SELECT config_json FROM lab_exam_access WHERE id = 'all'").fetchone()
        finally:
            conn.close()
        db_cfg = json.loads(row[0]) if row else {}
        check("持久化配置已写入 DB lab_exam_access 行",
              bool(row) and db_cfg.get("open") is True and
              db_cfg.get("allowedStudents") == [NAME_WHITELIST] and
              db_cfg.get("allowedStudentIds") == ["2025300"], db_cfg)

        stop_server(proc, log_f)
        proc, log_f = None, None
        proc, BASE, log_f, log_path = start_server(tmp)

        code, j = get_config(TEACHER)
        d = j.get("data") or {}
        check("重启后 GET config 保留后台覆盖配置",
              code == 200 and d.get("open") is True and d.get("requireLogin") is True and
              d.get("allowedStudents") == [NAME_WHITELIST] and
              d.get("allowedStudentIds") == ["2025300"] and
              d.get("steps") == DEFAULT_STEPS and d.get("source") == "override" and
              d.get("overridden") is True and d.get("updatedAt") == saved_at, j)
        code, j = get_exam_access(tokens[NAME_BY_ID])
        check("重启后白名单学号学生仍 allowed",
              code == 200 and (j.get("data") or {}).get("allowed") is True and
              (j.get("data") or {}).get("steps") == DEFAULT_STEPS, j)
        code, j = get_exam_access(tokens[NAME_ZHANG])
        check("重启后非白名单张三仍 denied",
              code == 200 and (j.get("data") or {}).get("allowed") is False and
              (j.get("data") or {}).get("steps") == [], j)

        # ===== 8. teacher.html Playwright =====
        run_teacher_ui_test(TEACHER)

        # UI 保存后确认配置已更新（open=false）
        code, j = get_config(TEACHER)
        d = j.get("data") or {}
        check("教师页 UI 保存后的配置可被 API 读到",
              code == 200 and d.get("open") is False and
              d.get("allowedStudents") == [NAME_ZHANG, NAME_XU] and
              d.get("allowedStudentIds") == ["2025001", "2523161106"], j)

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
