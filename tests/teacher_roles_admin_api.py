# -*- coding: utf-8 -*-
"""超级用户/管理员角色体系 + 后台编辑学生信息 API 回归测试（自包含临时服务）。

覆盖：
  - 学生 /api/login、/api/me 返回 userRole/isSuper/isAdmin；
  - /api/login/admin：teacher、管理员学生（姓名/学号）、非管理员 403、密码错 401；
  - admin token 访问教师后台 API、/api/me 返回 role=admin+data；
  - profile 更新学号/班级/身份、清空、格式/冲突/非法角色/姓名不可改；
  - super/admin exam-access 解锁（默认 open=false 下仍 allowed+全部 steps）；普通学生受限；
  - super/admin attempt 放行且单次/重复/超时规则仍有效；
  - PUT progress 对 super/admin 放行 A 卷但继续始终过滤 final-exam-practical。

用法：
  python3 tests/teacher_roles_admin_api.py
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
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "exam-access-all.json"
STEP = "final-exam-practical"
DURATION = 90 * 60 * 1000
GROUPS = [
    {"id": "ping", "score": 3},
    {"id": "login", "score": 5},
    {"id": "docker", "score": 12},
    {"id": "page", "score": 10},
    {"id": "fw", "score": 8},
    {"id": "sshd", "score": 2},
]
ITEMS = [
    {"id": "ping_gw", "group": "网络连通（ping）", "label": "网关连通", "weight": 1, "ok": True},
    {"id": "ping_dns", "group": "网络连通（ping）", "label": "DNS 解析正常", "weight": 2, "ok": True},
    {"id": "login_ssh", "group": "远程登录（login）", "label": "SSH 登录成功", "weight": 2, "ok": True},
    {"id": "login_cred", "group": "远程登录（login）", "label": "凭据校验正确", "weight": 3, "ok": True},
    {"id": "docker_up", "group": "看板容器（docker）", "label": "容器已启动", "weight": 4, "ok": True},
    {"id": "docker_compose", "group": "看板容器（docker）", "label": "编排配置正确", "weight": 4, "ok": True},
    {"id": "docker_logs", "group": "看板容器（docker）", "label": "日志正常无报错", "weight": 4, "ok": True},
    {"id": "page_home", "group": "看板页面（page）", "label": "看板首页可访问", "weight": 5, "ok": True},
    {"id": "page_api", "group": "看板页面（page）", "label": "看板数据接口正常", "weight": 5, "ok": True},
    {"id": "fw_enabled", "group": "防火墙规则（fw）", "label": "ufw 已启用", "weight": 2, "ok": False},
    {"id": "fw_default_deny", "group": "防火墙规则（fw）", "label": "默认拒绝入站", "weight": 2, "ok": True},
    {"id": "fw_allow_ssh", "group": "防火墙规则（fw）", "label": "放行 SSH", "weight": 2, "ok": True},
    {"id": "fw_allow_web", "group": "防火墙规则（fw）", "label": "放行看板页面", "weight": 2, "ok": True},
    {"id": "fw_only", "group": "防火墙规则（fw）", "label": "仅开放必要端口", "weight": 4, "ok": True},
    {"id": "sshd_harden", "group": "SSH加固（sshd）", "label": "SSH 基础加固", "weight": 2, "ok": True},
    {"id": "sshd_port", "group": "SSH加固（sshd）", "label": "SSH 端口配置", "weight": 2, "ok": True},
    {"id": "sshd_root", "group": "SSH加固（sshd）", "label": "禁止 root 登录", "weight": 2, "ok": True},
    {"id": "sshd_key", "group": "SSH加固（sshd）", "label": "密钥登录配置", "weight": 2, "ok": True},
]
DEFAULT_STEPS = ["final-exam-lab", "final-exam-lab-b", "final-exam-practical"]

BASE = ""
TEACHER = ""
tokens = {}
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


def login_student(name, password="123456"):
    return call("POST", "/api/login", {"name": name, "password": password})


def login_admin(name, password):
    return call("POST", "/api/login/admin", {"name": name, "password": password})


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def prepare_temp_app():
    tmp = Path(tempfile.mkdtemp(prefix="teacher-roles-api-"))
    for f in ROOT.glob("*.js"):
        shutil.copy2(f, tmp / f.name)
    shutil.copy2(ROOT / "package.json", tmp / "package.json")
    shutil.copytree(ROOT / "routes", tmp / "routes")
    os.symlink(ROOT / "node_modules", tmp / "node_modules")
    (tmp / "data").mkdir()
    if (ROOT / "data" / "game-content.json").exists():
        shutil.copy2(ROOT / "data" / "game-content.json", tmp / "data" / "game-content.json")
    labs = tmp / "public" / "textbook" / "labs"
    labs.mkdir(parents=True)
    shutil.copy2(FIXTURE, labs / "all.json")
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


def profile(token, name, body):
    return call("PUT", "/api/teacher/student/" + urllib.parse.quote(name) + "/profile", body, token)


def main():
    global BASE, TEACHER
    tmp = prepare_temp_app()
    proc = log_f = None
    try:
        proc, BASE, log_f, log_path = start_server(tmp)
        db_path = tmp / "data" / "game.db"

        # ===== 1. 教师 admin 登录 =====
        code, j = login_admin("teacher", "admin123")
        TEACHER = j.get("token")
        check("/api/login/admin teacher 登录成功（role=teacher/name=teacher）",
              code == 200 and j.get("ok") and j.get("role") == "teacher" and
              j.get("name") == "teacher" and bool(TEACHER), j)
        code, j = call("GET", "/api/me", token=TEACHER)
        check("teacher /api/me 保持 role=teacher 且无学生 data",
              code == 200 and j.get("role") == "teacher" and j.get("name") == "teacher" and
              "data" not in j, j)
        code, j = login_admin("teacher", "wrong")
        check("teacher 密码错误 → 401 中文错误",
              code == 401 and j.get("ok") is False and bool(j.get("error")), (code, j))

        # 创建测试学生
        defs = [
            {"name": "张三", "studentId": "2025001", "className": "工网25C1"},
            {"name": "超级生", "studentId": "2025101", "className": "机电25D1"},
            {"name": "管理生", "studentId": "2025102", "className": "机电25D1"},
            {"name": "后台管理员", "studentId": "2025106", "className": "工网25C1"},
            {"name": "普通生", "studentId": "2025103", "className": "机电25D1"},
            {"name": "待编辑生", "studentId": "2025104", "className": "工网25C1"},
        ]
        code, j = call("POST", "/api/teacher/students", {"students": defs}, TEACHER)
        if not (code == 200 and j.get("ok") and len(j.get("added") or []) == 6):
            print("创建学生失败:", code, j, file=sys.stderr)
            return 2
        code, j = profile(TEACHER, "超级生", {"userRole": "super"})
        check("设置超级生 userRole=super 成功",
              code == 200 and (j.get("data") or {}).get("userRole") == "super", j)
        code, j = profile(TEACHER, "管理生", {"userRole": "admin"})
        check("设置管理生 userRole=admin 成功",
              code == 200 and (j.get("data") or {}).get("userRole") == "admin", j)
        code, j = profile(TEACHER, "后台管理员", {"userRole": "admin"})
        check("设置后台管理员 userRole=admin 成功",
              code == 200 and (j.get("data") or {}).get("userRole") == "admin", j)

        # ===== 2. 学生 login / me 返回 userRole/isSuper/isAdmin =====
        for name, role, sup, adm in [
            ("普通生", "user", False, False),
            ("超级生", "super", True, False),
            ("管理生", "admin", True, True),
        ]:
            code, j = login_student(name)
            d = j.get("data") or {}
            tokens[name] = j.get("token")
            check("学生登录 %s 返回 userRole/isSuper/isAdmin" % name,
                  code == 200 and j.get("role") == "student" and
                  d.get("userRole") == role and d.get("isSuper") is sup and d.get("isAdmin") is adm, j)
            code, m = call("GET", "/api/me", token=tokens[name])
            dm = m.get("data") or {}
            check("学生 /api/me %s 返回相同角色字段且保留原字段" % name,
                  code == 200 and m.get("role") == "student" and
                  dm.get("userRole") == role and dm.get("isSuper") is sup and dm.get("isAdmin") is adm and
                  "studentId" in dm and "className" in dm and "check" in dm and "stars" in dm, m)

        # ===== 3. /api/login/admin 管理员登录 =====
        code, j = login_admin("后台管理员", "123456")
        admin_by_name_token = j.get("token")
        d = j.get("data") or {}
        check("管理员学生按姓名登录 /api/login/admin 成功",
              code == 200 and j.get("ok") and j.get("role") == "admin" and
              j.get("name") == "后台管理员" and bool(admin_by_name_token) and
              j.get("mustChangePassword") is False and
              d.get("name") == "后台管理员" and d.get("studentId") == "2025106" and
              d.get("className") == "工网25C1" and d.get("userRole") == "admin", j)
        code, j = call("GET", "/api/me", token=admin_by_name_token)
        d = j.get("data") or {}
        check("管理员 /api/me 返回 role=admin + data 字段",
              code == 200 and j.get("role") == "admin" and j.get("name") == "后台管理员" and
              j.get("mustChangePassword") is False and d.get("studentId") == "2025106" and
              d.get("className") == "工网25C1" and d.get("userRole") == "admin" and
              d.get("isSuper") is True and d.get("isAdmin") is True, j)
        code, j = login_admin("2025106", "123456")
        admin_token = j.get("token")
        check("管理员学生按学号登录成功",
              code == 200 and j.get("role") == "admin" and j.get("name") == "后台管理员" and
              bool(admin_token), j)
        code, j = login_admin("普通生", "123456")
        check("普通学生 /api/login/admin → 403 中文错误",
              code == 403 and j.get("ok") is False and "管理员" in (j.get("error") or ""), (code, j))
        code, j = login_admin("超级生", "123456")
        check("超级用户（非管理员）/api/login/admin → 403",
              code == 403 and j.get("ok") is False, (code, j))
        code, j = login_admin("后台管理员", "wrong")
        check("管理员密码错误 → 401 中文错误",
              code == 401 and j.get("ok") is False and bool(j.get("error")), (code, j))

        # ===== 4. admin token 可访问教师后台 API =====
        code, j = call("GET", "/api/teacher/students", token=admin_token)
        rows = j.get("data") or []
        by_name = {r["name"]: r for r in rows}
        check("管理员 token 可访问 GET /api/teacher/students",
              code == 200 and len(rows) == 6 and
              by_name.get("超级生", {}).get("userRole") == "super" and
              by_name.get("管理生", {}).get("userRole") == "admin" and
              by_name.get("后台管理员", {}).get("userRole") == "admin" and
              by_name.get("普通生", {}).get("userRole") == "user", j)
        code, j = call("GET", "/api/teacher/student/" + urllib.parse.quote("超级生"), token=admin_token)
        check("管理员 token 可查看单生详情（含 userRole）",
              code == 200 and (j.get("data") or {}).get("userRole") == "super", j)
        code, j = call("GET", "/api/lab/exam-access/config", token=admin_token)
        check("管理员 token 可访问教师考试配置接口",
              code == 200 and j.get("ok") and "allowedClasses" in (j.get("data") or {}), j)
        code, j = call("GET", "/api/teacher/students", token=tokens["普通生"])
        check("普通学生 token 访问教师 API → 403", code == 403, (code, j))

        # ===== 5. 后台编辑学生信息 profile =====
        code, j = profile(admin_token, "待编辑生", {
            "studentId": "2025999", "className": "工网25C2", "userRole": "super"
        })
        d = j.get("data") or {}
        check("管理员 profile 更新学号/班级/身份成功",
              code == 200 and j.get("ok") and d.get("name") == "待编辑生" and
              d.get("studentId") == "2025999" and d.get("className") == "工网25C2" and
              d.get("userRole") == "super", j)
        code, j = call("GET", "/api/teacher/student/" + urllib.parse.quote("待编辑生"), token=TEACHER)
        d = j.get("data") or {}
        check("profile 更新后详情接口已生效",
              code == 200 and d.get("studentId") == "2025999" and
              d.get("className") == "工网25C2" and d.get("userRole") == "super", j)
        code, j = profile(TEACHER, "待编辑生", {"studentId": "", "className": ""})
        d = j.get("data") or {}
        check("profile 允许置空清除学号/班级且保留身份",
              code == 200 and d.get("studentId") == "" and d.get("className") == "" and
              d.get("userRole") == "super", j)
        bad_cases = [
            ({"userRole": "root"}, 400, "非法身份"),
            ({"studentId": "123"}, 400, "学号格式错误"),
            ({"studentId": "2025001"}, 409, "重复学号冲突"),
            ({"className": "班" * 33}, 400, "班级过长"),
            ({"className": "=bad"}, 400, "班级公式前缀"),
            ({"name": "改名尝试", "className": "工网25C1"}, 400, "禁止修改姓名"),
            ({}, 400, "空更新"),
        ]
        for body, want, label in bad_cases:
            code, j = profile(admin_token, "待编辑生", body)
            check("profile %s → %d" % (label, want),
                  code == want and j.get("ok") is False and bool(j.get("error")), (code, j))
        code, j = call("GET", "/api/teacher/student/" + urllib.parse.quote("待编辑生"), token=TEACHER)
        check("姓名不可改且原姓名仍存在",
              code == 200 and (j.get("data") or {}).get("name") == "待编辑生" and
              (j.get("data") or {}).get("userRole") == "super", j)
        code, j = profile(admin_token, "不存在学生", {"className": "x"})
        check("profile 不存在学生 → 404", code == 404, (code, j))
        code, j = profile(tokens["普通生"], "待编辑生", {"className": "x"})
        check("普通学生调用 profile → 403", code == 403, (code, j))

        # ===== 6. super/admin exam-access 解锁 =====
        code, j = call("GET", "/api/lab/exam-access")
        d = j.get("data") or {}
        check("默认未登录 exam-access 仍受限",
              code == 200 and d.get("open") is False and d.get("allowed") is False and
              d.get("steps") == [], j)
        code, j = call("GET", "/api/lab/exam-access", token=tokens["普通生"])
        d = j.get("data") or {}
        check("默认普通学生 exam-access 仍受限",
              code == 200 and d.get("open") is False and d.get("allowed") is False and
              d.get("steps") == [], j)
        for label, tok in [
            ("超级用户学生", tokens["超级生"]),
            ("管理员学生（student session）", tokens["管理生"]),
            ("管理员后台（admin session）", admin_token),
        ]:
            code, j = call("GET", "/api/lab/exam-access", token=tok)
            d = j.get("data") or {}
            steps = d.get("steps") or []
            check("open=false 下 %s exam-access 解锁 open/allowed/steps" % label,
                  code == 200 and d.get("open") is True and d.get("requireLogin") is True and
                  d.get("allowed") is True and
                  all(s in steps for s in DEFAULT_STEPS), j)

        # ===== 7. super/admin attempt 放行 + 单次/超时规则 =====
        code, j = call("GET", "/api/lab/exam-attempt?step=" + STEP, token=tokens["普通生"])
        check("普通学生未开放 attempt → 403",
              code == 403 and j.get("error") == '考试暂未开放或当前账号不在开放范围', (code, j))
        code, j = call("POST", "/api/lab/exam-attempt/start", {"step": STEP}, tokens["普通生"])
        check("普通学生未开放 start → 403",
              code == 403 and j.get("error") == '考试暂未开放或当前账号不在开放范围', (code, j))

        code, j = call("POST", "/api/lab/exam-attempt/start", {"step": STEP}, tokens["超级生"])
        d = j.get("data") or {}
        super_start = d.get("startedAt")
        check("超级学生在 open=false 下可 start attempt",
              code == 200 and d.get("status") == "in_progress" and isinstance(super_start, int), j)
        time.sleep(0.03)
        code, j = call("POST", "/api/lab/exam-attempt/start", {"step": STEP}, tokens["超级生"])
        d = j.get("data") or {}
        check("超级学生重复 start 不重置（单次 attempt 规则仍有效）",
              code == 200 and d.get("startedAt") == super_start, j)
        code, j = call("POST", "/api/lab/exam-attempt/submit", {
            "step": STEP, "reason": "manual", "groups": GROUPS, "items": ITEMS
        }, tokens["超级生"])
        d = j.get("data") or {}
        check("超级学生 submit 成功",
              code == 200 and d.get("status") == "submitted" and d.get("score") == 40 and
              len(d.get("items") or []) == 18, j)
        code, j = call("POST", "/api/lab/exam-attempt/submit", {
            "step": STEP, "reason": "manual", "groups": GROUPS, "items": ITEMS
        }, tokens["超级生"])
        check("超级学生重复提交 → 409",
              code == 409 and j.get("error") == '本场考试已交卷，不能重复提交', (code, j))
        code, j = call("POST", "/api/lab/exam-attempt/start", {"step": STEP}, tokens["超级生"])
        check("超级学生交卷后 start 不新建，仍返回 submitted",
              code == 200 and (j.get("data") or {}).get("status") == "submitted" and
              (j.get("data") or {}).get("startedAt") == super_start, j)

        # 管理员后台 session 也可进入独立考试；随后测试超时锁定仍有效
        code, j = call("POST", "/api/lab/exam-attempt/start", {"step": STEP}, admin_token)
        d = j.get("data") or {}
        admin_start = d.get("startedAt")
        check("管理员后台 session 可 start attempt",
              code == 200 and d.get("status") == "in_progress" and isinstance(admin_start, int), j)
        code, j = call("GET", "/api/lab/exam-attempt?step=" + STEP, token=admin_token)
        check("管理员后台 session GET 自己的 attempt",
              code == 200 and (j.get("data") or {}).get("startedAt") == admin_start, j)

        # 超时模拟：停服修改 started_at > deadline+5s，重启后提交应 409 锁定
        stop_server(proc, log_f)
        proc = log_f = None
        conn = sqlite3.connect(str(db_path), timeout=5)
        try:
            conn.execute("UPDATE lab_exam_attempts SET started_at=? WHERE student=? AND step=?",
                         (int(time.time() * 1000) - DURATION - 6000, "后台管理员", STEP))
            conn.commit()
        finally:
            conn.close()
        proc, BASE, log_f, log_path = start_server(tmp)
        code, j = login_admin("不存在账号", "123456")
        check("不存在账号 /api/login/admin → 401（重启后单独验证）",
              code == 401 and j.get("ok") is False, (code, j))
        code, j = call("GET", "/api/lab/exam-attempt?step=" + STEP, token=admin_token)
        d = j.get("data") or {}
        check("管理员 attempt 超时后 GET 返回 expired",
              code == 200 and d.get("status") == "expired" and d.get("remainingMs") == 0, j)
        code, j = call("POST", "/api/lab/exam-attempt/submit", {
            "step": STEP, "reason": "timeout", "groups": GROUPS, "items": ITEMS
        }, admin_token)
        check("管理员 attempt 超时后 submit → 409 自动交卷文案",
              code == 409 and j.get("error") == '考试时间已结束，已自动交卷', (code, j))

        # ===== 8. PUT progress：super/admin 放行 A/B，但实操继续始终过滤 =====
        now = int(time.time() * 1000)
        payload = {
            "lab": "all",
            "done": {"final-exam-practical": 1, "final-exam-lab": 1, "normal-step": 1},
            "doneAt": {"final-exam-practical": now, "final-exam-lab": now, "normal-step": now},
            "total": 4,
            "startedAt": now - 1000,
            "meta": {
                "scores": {"final-exam-practical": 40, "final-exam-lab": 40},
                "assessItems": {
                    "final-exam-practical": {"at": now, "score": 40, "items": ITEMS},
                    "final-exam-lab": {"at": now, "score": 40, "items": [
                        {"id": "exam_ip", "ok": True}, {"id": "exam_ssh", "ok": True},
                        {"id": "exam_backup", "ok": True}]},
                },
                "hintsUsed": {"final-exam-practical": 1, "final-exam-lab": 1},
                "assessMs": {"final-exam-practical": 60000, "final-exam-lab": 60000},
                "assessTouch": {"final-exam-practical": now, "final-exam-lab": now},
                "hints": {"final-exam-practical": 1, "final-exam-lab": 1, "normal-step": 1},
            },
        }
        code, j = call("PUT", "/api/lab/progress", payload, tokens["超级生"])
        d = j.get("data") or {}
        filtered = j.get("filtered") or []
        check("super 的 PUT progress：A 卷保存成功，final-exam-practical 始终过滤",
              code == 200 and "final-exam-practical" in filtered and
              "final-exam-lab" not in filtered and
              d.get("done", {}).get("final-exam-lab") == 1 and
              d.get("done", {}).get("normal-step") == 1 and
              "final-exam-practical" not in d.get("done", {}) and
              "final-exam-practical" not in ((d.get("meta") or {}).get("scores") or {}) and
              "final-exam-practical" not in ((d.get("meta") or {}).get("assessItems") or {}) and
              "final-exam-practical" not in ((d.get("meta") or {}).get("hintsUsed") or {}) and
              "final-exam-practical" not in ((d.get("meta") or {}).get("assessMs") or {}) and
              "final-exam-practical" not in ((d.get("meta") or {}).get("assessTouch") or {}) and
              "final-exam-practical" not in ((d.get("meta") or {}).get("hints") or {}), j)
        code, j = call("PUT", "/api/lab/progress", payload, admin_token)
        check("admin 后台 session 调 PUT progress（学生专属）→ 403",
              code == 403, (code, j))

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
