# -*- coding: utf-8 -*-
"""期末考试访问控制 API 回归测试（自包含临时服务 + 临时 DB + 临时 all.json）。

覆盖：
  - 未登录 PUT 401；教师 PUT 403；
  - 姓名白名单 / 学号白名单学生可保存 exam step 完整的 done/scores/assessItems，
    教师导出可见；
  - 非白名单学生 exam step 的 done/doneAt/scores/assessItems/hintsUsed/assessMs/
    assessTouch/hints 被静默过滤，DB 中查不到；同请求普通步骤正常保存；
  - all.json 顶层 examAccess 生效，并验证缓存按 mtime 热更新（含 snake_case 兼容）；
  - 空白名单语义：requireLogin=true 且白名单为空时仅要求登录（已登录学生可写）。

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
NORMAL_STEP = "normal-step"
NORMAL_ASSESS = "normal-assess"

NAME_OK = "白名单姓名"
NAME_BY_ID = "学号白名单生"
NAME_DENY = "未授权学生"
NAME_EMPTY_WHITELIST = "空白名单生"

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
    if (ROOT / "package.json").exists():
        shutil.copy2(ROOT / "package.json", tmp / "package.json")
    shutil.copytree(ROOT / "routes", tmp / "routes")
    os.symlink(ROOT / "node_modules", tmp / "node_modules")
    (tmp / "data").mkdir()
    labs = tmp / "public" / "textbook" / "labs"
    labs.mkdir(parents=True)
    shutil.copy2(FIXTURE, labs / "all.json")
    return tmp, labs / "all.json"


def start_server(tmp):
    port = free_port()
    env = os.environ.copy()
    env["PORT"] = str(port)
    log_path = tmp / "server.log"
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


def put_progress(token, payload):
    return call("PUT", "/api/lab/progress", payload, token)


def fetch_db_row(db_path, student, lab="all"):
    conn = sqlite3.connect(str(db_path), timeout=5)
    try:
        cur = conn.execute(
            "SELECT done_json, done_at_json, meta_json FROM lab_progress WHERE student = ? AND lab = ?",
            (student, lab))
        row = cur.fetchone()
        return row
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


def main():
    global BASE, TEACHER
    tmp, all_path = prepare_temp_app()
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

        code, j = call("POST", "/api/teacher/students", {"students": [
            {"name": NAME_OK, "studentId": "2025003", "className": "考试班"},
            {"name": NAME_BY_ID, "studentId": "2025001", "className": "考试班"},
            {"name": NAME_DENY, "studentId": "2025009", "className": "考试班"},
            {"name": NAME_EMPTY_WHITELIST, "studentId": "2025010", "className": "考试班"},
        ]}, TEACHER)
        if not (code == 200 and j.get("ok")):
            print("创建测试学生失败:", code, j, file=sys.stderr)
            return 2

        tokens = {}
        for n in (NAME_OK, NAME_BY_ID, NAME_DENY, NAME_EMPTY_WHITELIST):
            code, j = login(n)
            if not (code == 200 and j.get("ok")):
                print("登录测试学生失败:", n, code, j, file=sys.stderr)
                return 2
            tokens[n] = j["token"]

        now = int(time.time() * 1000)
        exam_items_ok = [{"id": "exam_ip", "ok": True}, {"id": "exam_ssh", "ok": True},
                         {"id": "exam_backup", "ok": True}]

        # 未登录 / 教师身份
        code, j = put_progress(None, {
            "lab": "all", "done": {STEP: 1}, "doneAt": {STEP: now},
            "meta": {"scores": {STEP: 50}}
        })
        check("未登录 PUT → 401", code == 401, (code, j))
        code, j = put_progress(TEACHER, {
            "lab": "all", "done": {STEP: 1}, "meta": {"scores": {STEP: 50}}
        })
        check("教师 PUT → 403", code == 403, (code, j))

        # 1) 姓名白名单学生保存 exam step 成功
        code, j = put_progress(tokens[NAME_OK], {
            "lab": "all",
            "done": {STEP: 1, NORMAL_STEP: 1},
            "doneAt": {STEP: now, NORMAL_STEP: now + 1},
            "total": 3,
            "startedAt": now - 3000,
            "meta": {
                "scores": {STEP: 50},
                "assessItems": {STEP: {"at": now, "score": 50, "items": exam_items_ok}},
                "hintsUsed": {STEP: 1},
                "assessMs": {STEP: 60000},
                "assessTouch": {STEP: now},
                "hints": {STEP: 1},
            },
        })
        d = j.get("data") or {}
        m = d.get("meta") or {}
        check("姓名白名单：PUT 成功且未过滤",
              code == 200 and j.get("ok") and not (j.get("filtered") or []), j)
        check("姓名白名单：exam done/doneAt 已保存",
              d.get("done", {}).get(STEP) == 1 and d.get("doneAt", {}).get(STEP) == now, d)
        check("姓名白名单：exam scores/assessItems 已保存",
              m.get("scores", {}).get(STEP) == 50 and
              (m.get("assessItems", {}).get(STEP) or {}).get("score") == 50 and
              len((m.get("assessItems", {}).get(STEP) or {}).get("items") or []) == 3, m)
        check("姓名白名单：hintsUsed/assessMs/assessTouch/hints 已保存",
              m.get("hintsUsed", {}).get(STEP) == 1 and
              m.get("assessMs", {}).get(STEP) == 60000 and
              m.get("assessTouch", {}).get(STEP) == now and
              m.get("hints", {}).get(STEP) == 1, m)

        # 2) 学号白名单学生保存 exam step 成功（分数 40）
        now2 = now + 1000
        code, j = put_progress(tokens[NAME_BY_ID], {
            "lab": "all",
            "done": {STEP: 1},
            "doneAt": {STEP: now2},
            "total": 3,
            "meta": {
                "scores": {STEP: 40},
                "assessItems": {STEP: {"at": now2, "score": 40, "items": [
                    {"id": "exam_ip", "ok": True},
                    {"id": "exam_ssh", "ok": True},
                    {"id": "exam_backup", "ok": False},
                ]}},
                "hintsUsed": {STEP: 2},
                "assessMs": {STEP: 90000},
            },
        })
        d = j.get("data") or {}
        m = d.get("meta") or {}
        check("学号白名单：PUT 成功且 exam 已保存",
              code == 200 and d.get("done", {}).get(STEP) == 1 and
              m.get("scores", {}).get(STEP) == 40 and
              (m.get("assessItems", {}).get(STEP) or {}).get("score") == 40, j)

        # 3) 非白名单学生：exam step 全部过滤，同请求普通步骤保留
        now3 = now + 2000
        code, j = put_progress(tokens[NAME_DENY], {
            "lab": "all",
            "done": {STEP: 1, NORMAL_STEP: 1, NORMAL_ASSESS: 1},
            "doneAt": {STEP: now3, NORMAL_STEP: now3, NORMAL_ASSESS: now3},
            "total": 3,
            "startedAt": now3 - 5000,
            "meta": {
                "scores": {STEP: 50, NORMAL_ASSESS: 80},
                "assessItems": {
                    STEP: {"at": now3, "score": 50, "items": exam_items_ok},
                    NORMAL_ASSESS: {"at": now3, "score": 80, "items": [
                        {"id": "normal_check", "ok": True}
                    ]},
                },
                "hintsUsed": {STEP: 2, NORMAL_ASSESS: 1},
                "assessMs": {STEP: 60000, NORMAL_ASSESS: 120000},
                "assessTouch": {STEP: now3, NORMAL_ASSESS: now3},
                "hints": {STEP: 1, NORMAL_STEP: 1},
            },
        })
        d = j.get("data") or {}
        m = d.get("meta") or {}
        check("非白名单：PUT 仍 200 静默过滤",
              code == 200 and j.get("ok") and STEP in (j.get("filtered") or []), j)
        check("非白名单：普通步骤同次保存成功",
              d.get("done", {}).get(NORMAL_STEP) == 1 and
              d.get("done", {}).get(NORMAL_ASSESS) == 1 and
              m.get("scores", {}).get(NORMAL_ASSESS) == 80 and
              (m.get("assessItems", {}).get(NORMAL_ASSESS) or {}).get("score") == 80 and
              m.get("hints", {}).get(NORMAL_STEP) == 1, d)
        assert_exam_absent_in_api(d, "非白名单 PUT 响应")
        check("非白名单：普通 doneAt 保留",
              d.get("doneAt", {}).get(NORMAL_STEP) == now3 and
              d.get("doneAt", {}).get(NORMAL_ASSESS) == now3, d.get("doneAt"))

        code, j = call("GET", "/api/lab/progress?lab=all", token=tokens[NAME_DENY])
        check("非白名单：GET progress 无 exam 进度", code == 200, (code, j))
        assert_exam_absent_in_api(j.get("data") or {}, "非白名单 GET progress")

        # 直接查临时 DB，确认没有落库 exam step
        row = fetch_db_row(db_path, NAME_DENY)
        check("非白名单：临时 DB 存在进度行", bool(row), row)
        if row:
            done_json = json.loads(row[0] or "{}")
            done_at_json = json.loads(row[1] or "{}")
            meta_json = json.loads(row[2] or "{}")
            db_clean = (
                STEP not in done_json and STEP not in done_at_json and
                all(STEP not in (meta_json.get(k) or {})
                    for k in ("scores", "assessItems", "hintsUsed", "assessMs", "assessTouch", "hints"))
            )
            check("非白名单：DB 查不到 exam done/成绩/分项", db_clean,
                  {"done": done_json, "meta": meta_json})
            check("非白名单：DB 普通步骤保留",
                  done_json.get(NORMAL_STEP) == 1 and
                  (meta_json.get("scores") or {}).get(NORMAL_ASSESS) == 80,
                  {"done": done_json, "meta": meta_json})

        # 4) 教师导出：白名单可见，非白名单未提交
        qstep = urllib.parse.quote(STEP)
        status, _, raw = raw_get("/api/lab/exam-export.csv?step=" + qstep, token=TEACHER)
        rows = csv_rows(raw)
        by_name = {r[0]: r for r in rows[1:]} if rows else {}
        r_ok = by_name.get(NAME_OK) or []
        r_id = by_name.get(NAME_BY_ID) or []
        r_deny = by_name.get(NAME_DENY) or []
        check("教师导出：姓名白名单已提交 50 分",
              status == 200 and len(r_ok) >= 5 and r_ok[3] == "是" and r_ok[4] == "50", r_ok)
        check("教师导出：学号白名单已提交 40 分",
              status == 200 and len(r_id) >= 5 and r_id[3] == "是" and r_id[4] == "40", r_id)
        check("教师导出：非白名单未提交、无成绩",
              status == 200 and len(r_deny) >= 5 and r_deny[3] == "否" and r_deny[4] == "",
              r_deny)
        status, _, raw_checks = raw_get(
            "/api/lab/exam-export-checks.csv?step=" + qstep, token=TEACHER)
        check_rows = csv_rows(raw_checks)
        check_names = [r[0] for r in check_rows[1:] if r]
        check("教师导出明细：仅白名单学生有行",
              status == 200 and check_names.count(NAME_OK) == 3 and
              check_names.count(NAME_BY_ID) == 3 and NAME_DENY not in check_names,
              check_names)

        # 5) 缓存热更新 + snake_case 兼容：把未授权学生加入姓名白名单
        cfg = json.loads(all_path.read_text(encoding="utf-8"))
        cfg.pop("examAccess", None)
        cfg["exam_access"] = {
            "require_login": True,
            "allowed_students": [NAME_OK, NAME_DENY],
            "allowed_student_ids": ["2025001", "2523161106"],
        }
        all_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        t = time.time() + 5
        os.utime(all_path, (t, t))
        now4 = now + 3000
        code, j = put_progress(tokens[NAME_DENY], {
            "lab": "all",
            "done": {STEP: 1},
            "doneAt": {STEP: now4},
            "meta": {
                "scores": {STEP: 45},
                "assessItems": {STEP: {"at": now4, "score": 45, "items": exam_items_ok}},
                "hintsUsed": {STEP: 1},
                "assessMs": {STEP: 30000},
                "assessTouch": {STEP: now4},
            },
        })
        d = j.get("data") or {}
        m = d.get("meta") or {}
        check("热更新 + snake_case：新白名单学生可写 exam step",
              code == 200 and not (j.get("filtered") or []) and
              d.get("done", {}).get(STEP) == 1 and
              m.get("scores", {}).get(STEP) == 45 and
              (m.get("assessItems", {}).get(STEP) or {}).get("score") == 45 and
              m.get("hintsUsed", {}).get(STEP) == 1 and
              m.get("assessMs", {}).get(STEP) == 30000 and
              m.get("assessTouch", {}).get(STEP) == now4, j)
        status, _, raw = raw_get("/api/lab/exam-export.csv?step=" + qstep, token=TEACHER)
        by_name = {r[0]: r for r in csv_rows(raw)[1:]}
        r_deny2 = by_name.get(NAME_DENY) or []
        check("热更新后教师导出：该学生已提交 45 分",
              status == 200 and len(r_deny2) >= 5 and r_deny2[3] == "是" and r_deny2[4] == "45",
              r_deny2)

        # 6) 空白名单语义：requireLogin=true 且白名单为空时，登录学生即可写
        cfg["examAccess"] = {
            "requireLogin": True,
            "allowedStudents": [],
            "allowedStudentIds": [],
        }
        cfg.pop("exam_access", None)
        all_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        t2 = t + 5
        os.utime(all_path, (t2, t2))
        now5 = now + 4000
        code, j = put_progress(tokens[NAME_EMPTY_WHITELIST], {
            "lab": "all",
            "done": {STEP: 1},
            "doneAt": {STEP: now5},
            "meta": {"scores": {STEP: 35}},
        })
        d = j.get("data") or {}
        check("空白名单：requireLogin=true 时登录学生可写 exam step",
              code == 200 and not (j.get("filtered") or []) and
              d.get("done", {}).get(STEP) == 1 and
              (d.get("meta") or {}).get("scores", {}).get(STEP) == 35, j)

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
        if log_f is not None:
            log_f.close()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
