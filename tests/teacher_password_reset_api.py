# -*- coding: utf-8 -*-
"""教师后台“重置学生密码为 123456”与密码规则一致性 API 回归测试。

自包含临时 app / 临时 DB / 临时端口，不碰 worktree 或生产数据。

覆盖：
  - 新建学生默认密码 123456 可登录；列表/详情/学生 /me 显示 hasPassword=false、isDefaultPassword=true；
  - 教师设置合法自定义密码成功；旧默认失败、新密码成功；列表/详情/学生 /me 显示 true/false；
  - {password:'123456'} / {password:''} / {} 三种重置语义都回落初始 bcrypt 默认密码；
  - 弱密码（<8、缺大写/小写/数字）400 中文错误且不改密码；
  - 未登录 401、学生 403、不存在学生 404；重置写入 bcrypt hash + password_changed_at NULL + must_change_password 0。

用法：
  python3 tests/teacher_password_reset_api.py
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
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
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


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def prepare_temp_app():
    tmp = Path(tempfile.mkdtemp(prefix="teacher-pw-reset-"))
    for f in ROOT.glob("*.js"):
        shutil.copy2(f, tmp / f.name)
    shutil.copy2(ROOT / "package.json", tmp / "package.json")
    shutil.copytree(ROOT / "routes", tmp / "routes")
    os.symlink(ROOT / "node_modules", tmp / "node_modules")
    (tmp / "data").mkdir()
    if (ROOT / "data" / "game-content.json").exists():
        shutil.copy2(ROOT / "data" / "game-content.json", tmp / "data" / "game-content.json")
    (tmp / "public").mkdir()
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


def login(name, password):
    return call("POST", "/api/login", {"name": name, "password": password})


def main():
    global BASE, TEACHER
    tmp = prepare_temp_app()
    proc = log_f = None
    try:
        proc, BASE, log_f, log_path = start_server(tmp)
        db_path = tmp / "data" / "game.db"
        name = "密码测试生"
        enc = urllib.parse.quote(name)

        # 教师登录（/api/login/admin，teacher）
        code, j = call("POST", "/api/login/admin", {"name": "teacher", "password": "admin123"})
        TEACHER = j.get("token")
        if not (code == 200 and TEACHER):
            print("教师登录失败", code, j, file=sys.stderr)
            return 2

        # 创建新生（默认密码 123456）
        code, j = call("POST", "/api/teacher/students", {"students": [
            {"name": name, "studentId": "2025901", "className": "工网25C1"}
        ]}, TEACHER)
        if not (code == 200 and j.get("added") == [name]):
            print("创建学生失败", code, j, file=sys.stderr)
            return 2

        # 默认密码状态（列表 / 详情 / DB）
        code, j = call("GET", "/api/teacher/students", token=TEACHER)
        row = next((r for r in (j.get("data") or []) if r.get("name") == name), None)
        check("新建学生列表 hasPassword=false（默认 123456）",
              code == 200 and row is not None and row.get("hasPassword") is False, row)
        code, j = call("GET", "/api/teacher/student/" + enc, token=TEACHER)
        d = j.get("data") or {}
        check("新建学生详情 isDefaultPassword=true / hasPassword=false",
              code == 200 and d.get("isDefaultPassword") is True and d.get("hasPassword") is False, d)
        conn = sqlite3.connect(str(db_path), timeout=5)
        try:
            pwrow = conn.execute("SELECT password, password_changed_at, must_change_password FROM students WHERE name=?",
                                 (name,)).fetchone()
        finally:
            conn.close()
        check("新建学生 DB 存 bcrypt hash 且 password_changed_at=NULL/must_change=0",
              bool(pwrow) and str(pwrow[0]).startswith("$2") and
              pwrow[1] is None and pwrow[2] == 0, pwrow)

        # 默认密码登录成功，/api/student/me hasPassword=false
        code, j = login(name, "123456")
        student_token = j.get("token")
        check("默认密码 123456 登录成功", code == 200 and j.get("ok") and bool(student_token), j)
        code, j = call("GET", "/api/student/me", token=student_token)
        check("学生 /api/student/me 默认状态 hasPassword=false",
              code == 200 and (j.get("data") or {}).get("hasPassword") is False, j)

        # 教师设置合法自定义密码
        code, j = call("PUT", "/api/teacher/student/" + enc + "/password", {"password": "Abcd1234"}, TEACHER)
        check("教师设置合法自定义密码成功",
              code == 200 and j.get("ok") and (j.get("data") or {}).get("hasPassword") is True, j)
        code, j = call("GET", "/api/teacher/student/" + enc, token=TEACHER)
        d = j.get("data") or {}
        check("自定义密码后详情 isDefaultPassword=false / hasPassword=true",
              code == 200 and d.get("isDefaultPassword") is False and d.get("hasPassword") is True, d)
        code, j = call("GET", "/api/teacher/students", token=TEACHER)
        row = next((r for r in (j.get("data") or []) if r.get("name") == name), None)
        check("自定义密码后列表 hasPassword=true",
              code == 200 and row is not None and row.get("hasPassword") is True, row)

        # 弱密码校验（均 400 中文且不改密码）
        for weak, label in [
            ("abc", "<8 位"),
            ("Ab1", "<8 位短"),
            ("abcdefgh", "缺大写/数字"),
            ("ABCDEFGH1", "缺小写"),
            ("Abcdefgh", "缺数字"),
        ]:
            code, j = call("PUT", "/api/teacher/student/" + enc + "/password", {"password": weak}, TEACHER)
            err = j.get("error") or ""
            check("弱密码 %s → 400 中文错误" % label,
                  code == 400 and j.get("ok") is False and any("\u4e00" <= ch <= "\u9fff" for ch in err), (code, j))
        code, j = call("GET", "/api/teacher/student/" + enc, token=TEACHER)
        check("弱密码失败后仍为自定义密码未变更",
              code == 200 and (j.get("data") or {}).get("hasPassword") is True, j)

        # 旧默认密码失败、新自定义密码成功
        code, j = login(name, "123456")
        check("自定义后旧默认密码 123456 登录失败（401）", code == 401 and j.get("ok") is False, (code, j))
        code, j = login(name, "Abcd1234")
        student_token = j.get("token")
        check("自定义密码 Abcd1234 登录成功", code == 200 and j.get("ok") and bool(student_token), j)
        code, j = call("GET", "/api/student/me", token=student_token)
        check("学生 /api/student/me 自定义状态 hasPassword=true",
              code == 200 and (j.get("data") or {}).get("hasPassword") is True, j)

        # 重置为初始密码：发送 '123456'
        code, j = call("PUT", "/api/teacher/student/" + enc + "/password", {"password": "123456"}, TEACHER)
        check("教师重置 {password:'123456'} 成功且返回 {password:'',hasPassword:false}",
              code == 200 and j.get("ok") and j.get("data") == {"password": "", "hasPassword": False}, j)
        code, j = call("GET", "/api/teacher/student/" + enc, token=TEACHER)
        d = j.get("data") or {}
        check("重置后详情 isDefaultPassword=true / hasPassword=false",
              code == 200 and d.get("isDefaultPassword") is True and d.get("hasPassword") is False, d)
        code, j = call("GET", "/api/teacher/students", token=TEACHER)
        row = next((r for r in (j.get("data") or []) if r.get("name") == name), None)
        check("重置后列表 hasPassword=false",
              code == 200 and row is not None and row.get("hasPassword") is False, row)
        conn = sqlite3.connect(str(db_path), timeout=5)
        try:
            pwrow = conn.execute("SELECT password, password_changed_at, must_change_password FROM students WHERE name=?",
                                 (name,)).fetchone()
        finally:
            conn.close()
        check("重置后 DB 为 bcrypt 默认 hash 且 password_changed_at=NULL/must_change=0",
              bool(pwrow) and str(pwrow[0]).startswith("$2") and
              pwrow[1] is None and pwrow[2] == 0, pwrow)

        # 重置后旧自定义失败、默认 123456 成功
        code, j = login(name, "Abcd1234")
        check("重置后旧自定义密码登录失败（401）", code == 401 and j.get("ok") is False, (code, j))
        code, j = login(name, "123456")
        student_token = j.get("token")
        check("重置后初始密码 123456 登录成功", code == 200 and j.get("ok") and bool(student_token), j)
        code, j = call("GET", "/api/student/me", token=student_token)
        check("重置后学生 /api/student/me hasPassword=false",
              code == 200 and (j.get("data") or {}).get("hasPassword") is False, j)

        # 再设自定义，测试空串重置
        call("PUT", "/api/teacher/student/" + enc + "/password", {"password": "Xyzw9876"}, TEACHER)
        code, j = call("PUT", "/api/teacher/student/" + enc + "/password", {"password": ""}, TEACHER)
        check("教师重置 {password:''} 成功",
              code == 200 and j.get("data") == {"password": "", "hasPassword": False}, j)
        code, j = call("GET", "/api/teacher/student/" + enc, token=TEACHER)
        check("空串重置后详情恢复默认密码状态",
              code == 200 and (j.get("data") or {}).get("isDefaultPassword") is True and
              (j.get("data") or {}).get("hasPassword") is False, j)
        code, j = login(name, "123456")
        check("空串重置后 123456 登录成功", code == 200 and j.get("ok"), j)
        student_token = j.get("token")
        code, j = login(name, "Xyzw9876")
        check("空串重置后旧自定义 Xyzw9876 登录失败", code == 401, (code, j))

        # 再设自定义，测试缺省 password 重置
        call("PUT", "/api/teacher/student/" + enc + "/password", {"password": "Qwer1234"}, TEACHER)
        code, j = call("PUT", "/api/teacher/student/" + enc + "/password", {}, TEACHER)
        check("教师重置缺省 password（{}）成功",
              code == 200 and j.get("data") == {"password": "", "hasPassword": False}, j)
        code, j = call("GET", "/api/teacher/student/" + enc, token=TEACHER)
        check("缺省重置后详情恢复默认密码状态",
              code == 200 and (j.get("data") or {}).get("isDefaultPassword") is True and
              (j.get("data") or {}).get("hasPassword") is False, j)

        # 权限与不存在学生
        code, j = call("PUT", "/api/teacher/student/" + enc + "/password", {"password": "123456"})
        check("未登录重置密码 → 401", code == 401, (code, j))
        code, j = call("PUT", "/api/teacher/student/" + enc + "/password", {"password": "123456"}, student_token)
        check("学生 token 重置密码 → 403", code == 403, (code, j))
        code, j = call("PUT", "/api/teacher/student/" + urllib.parse.quote("不存在学生") + "/password",
                       {"password": "123456"}, TEACHER)
        check("重置不存在学生 → 404 中文错误",
              code == 404 and "不存在" in (j.get("error") or ""), (code, j))
        code, j = call("PUT", "/api/teacher/student/" + urllib.parse.quote("不存在学生") + "/password",
                       {"password": "Abcd1234"}, TEACHER)
        check("设置不存在学生自定义密码 → 404", code == 404, (code, j))

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
