# -*- coding: utf-8 -*-
"""独立期末实操考试 attempt API 回归测试。

自包含：临时服务副本 + 临时 DB + 临时 all.json fixture。
覆盖：
  - 未开放/班外 403；开放后班级学生可进入；
  - start 创建/幂等不重置；GET 刷新 remainingMs；90 分钟到期 expired；
  - submit 成功、重复 409、超时 5 秒宽限内接受、超过 +5 秒拒绝并锁定；
  - 教师列表（班级过滤/未开始学生）、查看单生、改分校验与合计、备注/时间；
  - 重置后可重新 start；CSV 表头/内容/BOM/CRLF/公式注入；
  - 未登录 401 / 学生 403 等鉴权。

用法：
  python3 tests/lab_exam_attempt_api.py
"""
import csv
import io
import json
import os
import re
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
GROUPS_ORDER = ["ping", "login", "docker", "page", "fw", "sshd"]
MAXES = {"ping": 3, "login": 5, "docker": 12, "page": 10, "fw": 12, "sshd": 8}

NAME_ZHANG = "张三"
NAME_XU = "徐雯"
NAME_CLASS = "班级考生"
NAME_OUT = "班外考生"
NAME_IDLE = "未考学生"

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


def raw_get(path, token=None):
    req = urllib.request.Request(BASE + path, method="GET")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, dict(r.headers.items()), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers.items()), e.read()


def login(name, password="123456"):
    return call("POST", "/api/login", {"name": name, "password": password})


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def prepare_temp_app():
    tmp = Path(tempfile.mkdtemp(prefix="lab-exam-attempt-"))
    for f in ROOT.glob("*.js"):
        shutil.copy2(f, tmp / f.name)
    shutil.copy2(ROOT / "package.json", tmp / "package.json")
    shutil.copytree(ROOT / "routes", tmp / "routes")
    os.symlink(ROOT / "node_modules", tmp / "node_modules")
    (tmp / "data").mkdir()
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


def get_attempt(token, name=None, step=STEP):
    q = {"step": step}
    if name is not None:
        q["student"] = name
    url = "/api/lab/exam-attempt?" + urllib.parse.urlencode(q)
    return call("GET", url, token=token)


def start_attempt(token, step=STEP):
    return call("POST", "/api/lab/exam-attempt/start", {"step": step}, token)


def submit_attempt(token, body):
    payload = dict(body or {})
    payload["step"] = STEP
    return call("POST", "/api/lab/exam-attempt/submit", payload, token)


def groups_payload(scores):
    return [{"id": gid, "score": scores[gid]} for gid in GROUPS_ORDER]


PRACTICAL_ITEMS_18 = [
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


def make_items(n=None):
    return PRACTICAL_ITEMS_18 if n is None else PRACTICAL_ITEMS_18[:n]


def patch_started_at(db_path, student, started_at):
    conn = sqlite3.connect(str(db_path), timeout=5)
    try:
        conn.execute("UPDATE lab_exam_attempts SET started_at=?, updated_at=? WHERE student=? AND step=?",
                     (started_at, started_at, student, STEP))
        conn.commit()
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
            {"name": NAME_ZHANG, "studentId": "2025001", "className": "工网25C1"},
            {"name": NAME_XU, "studentId": "2523161106", "className": "工网25C1"},
            {"name": NAME_CLASS, "studentId": "2025400", "className": "工网25C1"},
            {"name": NAME_OUT, "studentId": "2025401", "className": "机电25D1"},
            {"name": NAME_IDLE, "studentId": "2025402", "className": "工网25C1"},
        ]
        code, j = call("POST", "/api/teacher/students", {"students": defs}, TEACHER)
        if not (code == 200 and j.get("ok")):
            print("创建测试学生失败:", code, j, file=sys.stderr)
            return 2
        for n in (NAME_ZHANG, NAME_XU, NAME_CLASS, NAME_OUT):
            code, j = login(n)
            if not (code == 200 and j.get("ok")):
                print("登录学生失败:", n, code, j, file=sys.stderr)
                return 2
            tokens[n] = j["token"]

        # ===== 1. 默认未开放：学生接口 403；教师接口鉴权 =====
        for label, fn in [
            ("GET attempt", lambda: get_attempt(tokens[NAME_ZHANG])),
            ("POST start", lambda: start_attempt(tokens[NAME_ZHANG])),
            ("POST submit", lambda: submit_attempt(tokens[NAME_ZHANG], {"groups": groups_payload(
                {"ping": 3, "login": 5, "docker": 12, "page": 10, "fw": 12, "sshd": 8}), "items": []})),
        ]:
            code, j = fn()
            check("未开放 %s → 403 指定文案" % label,
                  code == 403 and j.get("error") == '考试暂未开放或当前账号不在开放范围', (code, j))

        teacher_checks = [
            ("GET exam-attempts 未登录", lambda: call("GET", "/api/lab/exam-attempts?step=" + STEP)),
            ("GET exam-attempts 学生", lambda: call("GET", "/api/lab/exam-attempts?step=" + STEP, token=tokens[NAME_ZHANG])),
            ("GET 教师查看单生 未登录", lambda: call("GET", "/api/lab/exam-attempt?step=" + STEP + "&student=" + urllib.parse.quote(NAME_ZHANG))),
            ("GET 教师查看单生 学生", lambda: call("GET", "/api/lab/exam-attempt?step=" + STEP + "&student=" + urllib.parse.quote(NAME_ZHANG), token=tokens[NAME_ZHANG])),
            ("PUT score 未登录", lambda: call("PUT", "/api/lab/exam-attempt/score", {"step": STEP, "student": NAME_ZHANG, "groups": []})),
            ("PUT score 学生", lambda: call("PUT", "/api/lab/exam-attempt/score", {"step": STEP, "student": NAME_ZHANG, "groups": []}, token=tokens[NAME_ZHANG])),
            ("POST reset 未登录", lambda: call("POST", "/api/lab/exam-attempt/reset", {"step": STEP, "student": NAME_ZHANG})),
            ("POST reset 学生", lambda: call("POST", "/api/lab/exam-attempt/reset", {"step": STEP, "student": NAME_ZHANG}, token=tokens[NAME_ZHANG])),
            ("CSV 未登录", lambda: raw_get("/api/lab/exam-attempts.csv?step=" + STEP)),
            ("CSV 学生", lambda: raw_get("/api/lab/exam-attempts.csv?step=" + STEP, token=tokens[NAME_ZHANG])),
        ]
        for label, fn in teacher_checks:
            res = fn()
            if isinstance(res, tuple) and len(res) == 3:
                code = res[0]
            else:
                code = res[0]
            check("%s → 401/403" % label, code in (401, 403), (code, res[1] if len(res) > 1 else ""))

        # 教师开放考试（保留默认班级/名单：白名单优先，班级不扩大范围）
        code, j = call("PUT", "/api/lab/exam-access/config", {"open": True}, TEACHER)
        check("教师一键开放考试成功", code == 200 and (j.get("data") or {}).get("open") is True, j)
        code, j = get_attempt(tokens[NAME_OUT])
        check("已开放但非白名单/班外考生 → 403 指定文案",
              code == 403 and j.get("error") == '考试暂未开放或当前账号不在开放范围', (code, j))
        code, j = start_attempt(tokens[NAME_OUT])
        check("已开放但班外考生不能 start", code == 403, (code, j))
        code, j = get_attempt(tokens[NAME_CLASS])
        check("同班但不在姓名/学号白名单的班级考生 → 403（白名单优先，不整班放行）",
              code == 403 and j.get("error") == '考试暂未开放或当前账号不在开放范围', (code, j))
        code, j = start_attempt(tokens[NAME_CLASS])
        check("同班非白名单班级考生不能 start", code == 403, (code, j))

        # 清空姓名/学号白名单并勾选“开放班级”规则（整班开放），后续流程使用班级考生
        code, j = call("PUT", "/api/lab/exam-access/config",
                       {"allowedStudents": [], "allowedStudentIds": [],
                        "allowedStudentsEnabled": False, "allowedStudentIdsEnabled": False,
                        "allowedClassesEnabled": True}, TEACHER)
        check("清空白名单并勾选开放班级（整班开放）成功",
              code == 200 and (j.get("data") or {}).get("allowedClasses") == ["工网25C1"] and
              (j.get("data") or {}).get("allowedClassesEnabled") is True and
              (j.get("data") or {}).get("allowedStudents") == [] and
              (j.get("data") or {}).get("allowedStudentsEnabled") is False and
              (j.get("data") or {}).get("allowedStudentIds") == [] and
              (j.get("data") or {}).get("allowedStudentIdsEnabled") is False, j)
        code, j = get_attempt(tokens[NAME_CLASS])
        check("整班开放后同班班级考生可进入", code == 200, (code, j))
        code, j = get_attempt(tokens[NAME_OUT])
        check("整班开放后仍拒绝班外考生",
              code == 403 and j.get("error") == '考试暂未开放或当前账号不在开放范围', (code, j))

        # ===== 2. start / GET / 幂等 / 不重置 =====
        code, j = get_attempt(tokens[NAME_ZHANG])
        d = j.get("data") or {}
        check("未开始 GET attempt 返回 not_started 完整字段",
              code == 200 and d.get("step") == STEP and d.get("status") == "not_started" and
              d.get("startedAt") is None and d.get("deadlineAt") is None and d.get("remainingMs") == 0 and
              d.get("submittedAt") is None and d.get("score") is None and d.get("maxScore") == 50 and
              isinstance(d.get("serverNow"), int) and len(d.get("groups") or []) == 6 and
              d.get("items") == [] and d.get("teacherRemark") == "" and d.get("teacherModifiedAt") is None, j)
        check("groups 6 组且 max 合计 50",
              sum(int(g.get("max")) for g in d.get("groups") or []) == 50 and
              [g["id"] for g in d.get("groups") or []] == GROUPS_ORDER, d.get("groups"))

        code, j = start_attempt(tokens[NAME_ZHANG])
        d = j.get("data") or {}
        zhang_start = d.get("startedAt")
        zhang_deadline = d.get("deadlineAt")
        now_ms = int(time.time() * 1000)
        check("张三首次 start 创建 in_progress",
              code == 200 and d.get("status") == "in_progress" and isinstance(zhang_start, int) and
              zhang_start <= now_ms + 2000 and zhang_deadline == zhang_start + DURATION and
              5398000 <= d.get("remainingMs", -1) <= 5400000 and d.get("maxScore") == 50, j)
        check("start 返回 groups/items 字段",
              len(d.get("groups") or []) == 6 and isinstance(d.get("items"), list), d)
        time.sleep(0.05)
        code, j = start_attempt(tokens[NAME_ZHANG])
        d = j.get("data") or {}
        check("重复 start 幂等且不重置 started_at/deadlineAt",
              code == 200 and d.get("status") == "in_progress" and
              d.get("startedAt") == zhang_start and d.get("deadlineAt") == zhang_deadline, j)
        code, j = get_attempt(tokens[NAME_ZHANG])
        d = j.get("data") or {}
        check("GET attempt 刷新返回原 startedAt 与 remainingMs",
              code == 200 and d.get("status") == "in_progress" and d.get("startedAt") == zhang_start and
              0 < d.get("remainingMs", 0) < 5400000 and d.get("remainingMs") <= 5400000, j)

        code, j = start_attempt(tokens[NAME_XU])
        check("徐雯 start 成功", code == 200 and (j.get("data") or {}).get("status") == "in_progress", j)
        xu_start = (j.get("data") or {}).get("startedAt")
        code, j = start_attempt(tokens[NAME_CLASS])
        check("班级考生 start 成功", code == 200 and (j.get("data") or {}).get("status") == "in_progress", j)
        class_start = (j.get("data") or {}).get("startedAt")

        # ===== 3. submit 校验 + 正常提交（徐雯，score 缺省按 groups 求和） =====
        valid_groups = {"ping": 3, "login": 5, "docker": 12, "page": 10, "fw": 8, "sshd": 2}
        invalid_submits = [
            ({"reason": "manual", "items": make_items(2)}, "缺少 groups"),
            ({"reason": "manual", "groups": groups_payload(valid_groups)[:5], "items": []}, "groups 不足 6 组"),
            ({"reason": "manual", "groups": [{"id": "bad", "score": 1}] + groups_payload(valid_groups)[1:], "items": []}, "未知任务组"),
            ({"reason": "manual", "groups": groups_payload({**valid_groups, "ping": 4}), "items": []}, "组得分超上限"),
            ({"reason": "manual", "groups": groups_payload(valid_groups), "score": 51, "items": []}, "总分超过 50"),
            ({"reason": "manual", "groups": groups_payload(valid_groups), "items": [{"id": "x", "weight": "3", "ok": True}]}, "item weight 非数字"),
            ({"reason": "manual", "groups": groups_payload(valid_groups), "items": [{"id": "", "weight": 1, "ok": True}]}, "item id 为空"),
            ({"reason": "manual", "groups": groups_payload(valid_groups), "items": [{"id": "x", "weight": 1, "ok": "yes"}]}, "item ok 非布尔"),
            ({"reason": "bad", "groups": groups_payload(valid_groups), "items": []}, "非法 reason"),
        ]
        for body, label in invalid_submits:
            code, j = submit_attempt(tokens[NAME_XU], body)
            check("submit 校验 %s → 400" % label,
                  code == 400 and j.get("ok") is False and bool(j.get("error")), (code, j))
        code, j = get_attempt(tokens[NAME_XU])
        check("校验失败后徐雯仍 in_progress", (j.get("data") or {}).get("status") == "in_progress", j)

        code, j = submit_attempt(tokens[NAME_XU], {
            "reason": "manual",
            "groups": groups_payload(valid_groups),
            "items": make_items(),
            "elapsedMs": 123456,
        })
        d = j.get("data") or {}
        xu_submitted = d.get("submittedAt")
        check("徐雯提交成功（score 缺省由 groups 求和=40）",
              code == 200 and d.get("status") == "submitted" and d.get("score") == 40 and
              d.get("submitReason") == "manual" and isinstance(xu_submitted, int) and
              d.get("startedAt") == xu_start and d.get("maxScore") == 50, j)
        submitted_items = d.get("items") or []
        by_item = {it["id"]: it for it in submitted_items}
        check("提交接受 18 条 items（含 fw_enabled 2 + fw_only 4）且 6 组得分正确",
              {g["id"]: g["score"] for g in d.get("groups") or []} == valid_groups and
              len(submitted_items) == 18 and by_item.get("fw_enabled", {}).get("weight") == 2 and
              by_item.get("fw_enabled", {}).get("ok") is False and
              by_item.get("fw_only", {}).get("weight") == 4, d)
        code, j = submit_attempt(tokens[NAME_XU], {
            "reason": "manual", "groups": groups_payload(valid_groups), "items": []})
        check("重复提交 → 409 指定文案",
              code == 409 and j.get("error") == '本场考试已交卷，不能重复提交', (code, j))
        code, j = start_attempt(tokens[NAME_XU])
        d = j.get("data") or {}
        check("已交卷后 start 不新建，返回 submitted 原记录",
              code == 200 and d.get("status") == "submitted" and d.get("startedAt") == xu_start and
              d.get("submittedAt") == xu_submitted, j)

        # ===== 4. 教师列表/查看/改分鉴权与校验 =====
        code, j = call("GET", "/api/lab/exam-attempts?step=" + STEP + "&class=" + urllib.parse.quote("工网25C1"), token=TEACHER)
        rows = j.get("data") or []
        by_name = {r["name"]: r for r in rows}
        check("教师列表按班级过滤（工网25C1 共4人）",
              code == 200 and len(rows) == 4 and NAME_OUT not in by_name and
              all(r["className"] == "工网25C1" for r in rows), rows)
        check("教师列表含未开始学生行",
              NAME_IDLE in by_name and by_name[NAME_IDLE]["status"] == "not_started" and
              by_name[NAME_IDLE]["score"] is None and
              all(g["score"] is None for g in by_name[NAME_IDLE]["groups"]), by_name.get(NAME_IDLE))
        check("教师列表含已交卷学生（徐雯 40 分）",
              by_name.get(NAME_XU, {}).get("status") == "submitted" and
              by_name.get(NAME_XU, {}).get("score") == 40 and
              by_name.get(NAME_XU, {}).get("maxScore") == 50 and
              by_name.get(NAME_XU, {}).get("groupScores", {}).get("docker") == 12 and
              by_name.get(NAME_XU, {}).get("teacherAdjusted") is False,
              by_name.get(NAME_XU))
        code, j = call("GET", "/api/lab/exam-attempts?step=" + STEP + "&class=" + urllib.parse.quote("机电25D1"), token=TEACHER)
        rows_out = j.get("data") or []
        check("教师列表按班级过滤（机电25D1 共1人）",
              code == 200 and len(rows_out) == 1 and rows_out[0]["name"] == NAME_OUT and
              rows_out[0]["status"] == "not_started", rows_out)
        code, j = call("GET", "/api/lab/exam-attempts?step=" + STEP, token=TEACHER)
        check("教师列表不限班级返回全部学生", code == 200 and len(j.get("data") or []) == 5, len(j.get("data") or []))
        code, j = call("GET", "/api/lab/exam-attempts?step=bad", token=TEACHER)
        check("教师列表非法 step → 400", code == 400, (code, j))

        code, j = get_attempt(TEACHER, NAME_XU)
        d = j.get("data") or {}
        check("教师查看徐雯完整结果",
              code == 200 and d.get("status") == "submitted" and d.get("score") == 40 and
              (d.get("student") or {}).get("name") == NAME_XU and
              len(d.get("groups") or []) == 6 and len(d.get("items") or []) == 18 and
              {it["id"] for it in d.get("items") or []} >= {"fw_enabled", "fw_only"} and
              d.get("teacherRemark") == "" and d.get("teacherModifiedAt") is None, j)
        code, j = get_attempt(TEACHER)
        check("教师查看缺少 student → 400", code == 400, (code, j))
        code, j = get_attempt(TEACHER, "不存在学生")
        check("教师查看不存在学生 → 404", code == 404, (code, j))
        code, j = get_attempt(TEACHER, NAME_XU, step="bad")
        check("教师查看非法 step → 400", code == 400, (code, j))

        code, j = call("PUT", "/api/lab/exam-attempt/score", {
            "step": STEP, "student": NAME_IDLE, "groups": groups_payload(valid_groups)
        }, TEACHER)
        check("修改未开始学生成绩 → 409", code == 409, (code, j))
        code, j = call("PUT", "/api/lab/exam-attempt/score", {
            "step": STEP, "student": NAME_ZHANG, "groups": groups_payload(valid_groups)
        }, TEACHER)
        check("修改考试中（张三）成绩 → 409", code == 409, (code, j))

        bad_groups = [{"id": "bad", "score": 1}] + groups_payload(valid_groups)[1:]
        bad_score_put = [
            ({"groups": groups_payload(valid_groups)[:5]}, "缺 1 组"),
            ({"groups": bad_groups}, "未知组 id"),
            ({"groups": groups_payload({**valid_groups, "sshd": 9})}, "超组上限"),
            ({"groups": groups_payload(valid_groups), "remark": 123}, "remark 非字符串"),
            ({"groups": groups_payload(valid_groups), "remark": "x" * 1001}, "remark 超长"),
        ]
        for extra, label in bad_score_put:
            body = {"step": STEP, "student": NAME_XU}
            body.update(extra)
            code, j = call("PUT", "/api/lab/exam-attempt/score", body, TEACHER)
            check("改分校验 %s → 400" % label, code == 400, (code, j))

        # ===== 5. 时间模拟：张三宽限 5 秒内自动交卷，班级考生超过 5 秒过期 =====
        stop_server(proc, log_f)
        proc = log_f = None
        now = int(time.time() * 1000)
        patch_started_at(db_path, NAME_ZHANG, now - DURATION - 3000)
        patch_started_at(db_path, NAME_CLASS, now - DURATION - 6000)
        proc, BASE, log_f, log_path = start_server(tmp)

        code, j = get_attempt(tokens[NAME_ZHANG])
        d = j.get("data") or {}
        check("超过 deadline 后 GET attempt 状态 expired / remainingMs=0",
              code == 200 and d.get("status") == "expired" and d.get("remainingMs") == 0 and
              d.get("submittedAt") is None, j)
        code, j = submit_attempt(tokens[NAME_ZHANG], {
            "reason": "timeout",
            "groups": groups_payload({"ping": 3, "login": 5, "docker": 12, "page": 10, "fw": 10, "sshd": 5}),
            "items": make_items(),
            "elapsedMs": 5400000,
            "score": 45,
        })
        d = j.get("data") or {}
        check("张三 deadline+3s（+5s 宽限内）timeout 提交被接受",
              code == 200 and d.get("status") == "submitted" and d.get("score") == 45 and
              d.get("submitReason") == "timeout" and d.get("startedAt") == now - DURATION - 3000 and
              d.get("submittedAt") is not None, j)
        zhang_submitted = d.get("submittedAt")
        code, j = submit_attempt(tokens[NAME_ZHANG], {
            "reason": "manual", "groups": groups_payload({"ping": 3, "login": 5, "docker": 12, "page": 10, "fw": 12, "sshd": 8}), "items": []})
        check("张三提交后重复提交 → 409", code == 409 and j.get("error") == '本场考试已交卷，不能重复提交', (code, j))

        code, j = get_attempt(tokens[NAME_CLASS])
        d = j.get("data") or {}
        class_expired_start = d.get("startedAt")
        check("班级考生 deadline+6s：GET 状态 expired / remainingMs=0",
              code == 200 and d.get("status") == "expired" and d.get("remainingMs") == 0 and
              d.get("score") is None and d.get("submittedAt") is None, j)
        code, j = start_attempt(tokens[NAME_CLASS])
        d = j.get("data") or {}
        check("expired 后 start 不新建，返回 expired 原 startedAt",
              code == 200 and d.get("status") == "expired" and d.get("startedAt") == class_expired_start, j)
        code, j = submit_attempt(tokens[NAME_CLASS], {
            "reason": "manual", "groups": groups_payload({"ping": 3, "login": 5, "docker": 12, "page": 10, "fw": 12, "sshd": 8}), "items": []})
        check("超过 deadline+5s 提交 → 409 指定文案",
              code == 409 and j.get("error") == '考试时间已结束，已自动交卷', (code, j))
        conn = sqlite3.connect(str(db_path), timeout=5)
        try:
            row = conn.execute("SELECT submitted_at, submit_reason, score FROM lab_exam_attempts WHERE student=? AND step=?",
                               (NAME_CLASS, STEP)).fetchone()
        finally:
            conn.close()
        check("班级考生超时后 DB 锁定：未提交、timeout 标记",
              bool(row) and row[0] is None and row[1] == "timeout" and row[2] is None, row)

        # ===== 6. 教师改分：张三 submitted、班级考生 expired 都可改 =====
        zhang_scores = {"ping": 3, "login": 5, "docker": 12, "page": 8, "fw": 10, "sshd": 4}  # 42
        code, j = call("PUT", "/api/lab/exam-attempt/score", {
            "step": STEP, "student": NAME_ZHANG,
            "groups": groups_payload(zhang_scores),
            "remark": "=SUM(A1:A2)"
        }, TEACHER)
        d = j.get("data") or {}
        check("教师修改张三成绩成功（6 组合计 42 + 备注 + 时间）",
              code == 200 and d.get("status") == "submitted" and d.get("score") == 42 and
              {g["id"]: g["score"] for g in d.get("groups") or []} == zhang_scores and
              len(d.get("items") or []) == 18 and d.get("teacherRemark") == "=SUM(A1:A2)" and
              isinstance(d.get("teacherModifiedAt"), int) and d.get("submittedAt") == zhang_submitted, j)
        code, j = get_attempt(TEACHER, NAME_ZHANG)
        d = j.get("data") or {}
        check("教师查看单生读到改分/备注/items 保留",
              code == 200 and d.get("score") == 42 and d.get("teacherRemark") == "=SUM(A1:A2)" and
              len(d.get("items") or []) == 18 and
              any(it.get("id") == "fw_enabled" for it in d.get("items") or []), j)

        expired_scores = {"ping": 3, "login": 2, "docker": 5, "page": 5, "fw": 3, "sshd": 2}  # 20
        code, j = call("PUT", "/api/lab/exam-attempt/score", {
            "step": STEP, "student": NAME_CLASS,
            "groups": groups_payload(expired_scores),
            "remark": "超时补分"
        }, TEACHER)
        d = j.get("data") or {}
        check("教师修改 expired 学生成绩成功（20 分）",
              code == 200 and d.get("status") == "expired" and d.get("score") == 20 and
              d.get("teacherRemark") == "超时补分" and isinstance(d.get("teacherModifiedAt"), int), j)

        # ===== 7. 教师列表反映改分状态 =====
        code, j = call("GET", "/api/lab/exam-attempts?step=" + STEP + "&class=" + urllib.parse.quote("工网25C1"), token=TEACHER)
        by_name = {r["name"]: r for r in (j.get("data") or [])}
        check("教师列表：张三教师调整标记/42 分/备注",
              by_name.get(NAME_ZHANG, {}).get("score") == 42 and
              by_name.get(NAME_ZHANG, {}).get("teacherAdjusted") is True and
              by_name.get(NAME_ZHANG, {}).get("teacherRemark") == "=SUM(A1:A2)" and
              by_name.get(NAME_ZHANG, {}).get("teacherModifiedAt") is not None, by_name.get(NAME_ZHANG))
        check("教师列表：班级考生已超时/20 分/已调整",
              by_name.get(NAME_CLASS, {}).get("status") == "expired" and
              by_name.get(NAME_CLASS, {}).get("score") == 20 and
              by_name.get(NAME_CLASS, {}).get("teacherAdjusted") is True, by_name.get(NAME_CLASS))

        # ===== 8. CSV 导出内容 / BOM / CRLF / 公式注入 =====
        status, headers, raw = raw_get(
            "/api/lab/exam-attempts.csv?step=" + STEP + "&class=" + urllib.parse.quote("工网25C1"), token=TEACHER)
        text = raw.decode("utf-8-sig")
        rows = list(csv.reader(io.StringIO(text)))
        head = ["姓名", "学号", "班级", "状态", "开考时间", "交卷时间", "用时（分钟）", "总分（满分50）",
                "网络连通（3）", "远程登录（5）", "看板容器（12）", "看板页面（10）", "防火墙规则（12）", "SSH加固（8）",
                "提交方式", "教师调整", "备注"]
        check("CSV 响应 200/Content-Type/Cache/文件名/BOM+CRLF",
              status == 200 and "text/csv" in headers.get("Content-Type", "") and
              "no-store" in headers.get("Cache-Control", "") and
              bool(re.search(r'filename="final-exam-practical-\d{8}\.csv"',
                             headers.get("Content-Disposition", ""))) and
              raw.startswith(b"\xef\xbb\xbf") and b"\r\n" in raw, (status, headers, raw[:12]))
        check("CSV 表头 17 列完全一致", bool(rows) and rows[0] == head, rows[0] if rows else None)
        csv_by_name = {r[0]: r for r in rows[1:]} if rows else {}
        check("CSV 班级过滤仅工网25C1 4 行",
              len(rows) == 5 and set(csv_by_name.keys()) == {NAME_ZHANG, NAME_XU, NAME_CLASS, NAME_IDLE},
              list(csv_by_name.keys()))
        r_zhang = csv_by_name.get(NAME_ZHANG) or []
        check("CSV 张三：已交卷/超时交卷/42分/6组得分/教师调整/备注转义",
              len(r_zhang) == 17 and r_zhang[3] == "已交卷" and
              bool(re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$", r_zhang[5])) and
              r_zhang[7] == "42" and r_zhang[8:14] == ["3", "5", "12", "8", "10", "4"] and
              r_zhang[14] == "超时自动交卷" and r_zhang[15] == "是" and
              r_zhang[16] == "'=SUM(A1:A2)", r_zhang)
        r_xu = csv_by_name.get(NAME_XU) or []
        check("CSV 徐雯：手动交卷/40分/6组得分/无调整",
              len(r_xu) == 17 and r_xu[3] == "已交卷" and r_xu[7] == "40" and
              r_xu[8:14] == ["3", "5", "12", "10", "8", "2"] and
              r_xu[14] == "手动交卷" and r_xu[15] == "" and r_xu[16] == "", r_xu)
        r_cls = csv_by_name.get(NAME_CLASS) or []
        check("CSV 班级考生：已超时/未提交时间为空/改分20/教师调整",
              len(r_cls) == 17 and r_cls[3] == "已超时" and r_cls[5] == "" and r_cls[6] == "" and
              r_cls[7] == "20" and r_cls[8:14] == ["3", "2", "5", "5", "3", "2"] and
              r_cls[14] == "" and r_cls[15] == "是" and r_cls[16] == "超时补分", r_cls)
        r_idle = csv_by_name.get(NAME_IDLE) or []
        check("CSV 未考学生：未开始且其余列留空",
              len(r_idle) == 17 and r_idle[3] == "未开始" and all(v == "" for v in r_idle[4:]), r_idle)
        status, _, raw_out = raw_get(
            "/api/lab/exam-attempts.csv?step=" + STEP + "&class=" + urllib.parse.quote("机电25D1"), token=TEACHER)
        rows_out = list(csv.reader(io.StringIO(raw_out.decode("utf-8-sig"))))
        check("CSV 按机电25D1 过滤仅班外考生",
              status == 200 and len(rows_out) == 2 and rows_out[1][0] == NAME_OUT and rows_out[1][3] == "未开始",
              rows_out)
        status, _, raw_bad = raw_get("/api/lab/exam-attempts.csv?step=bad", token=TEACHER)
        check("CSV 非法 step → 400", status == 400, status)

        # ===== 9. 重置后可重新开始 =====
        code, j = call("POST", "/api/lab/exam-attempt/reset", {"step": STEP, "student": NAME_CLASS}, TEACHER)
        check("重置 expired 学生成功", code == 200 and j.get("ok") and
              (j.get("data") or {}).get("student") == NAME_CLASS, j)
        code, j = get_attempt(TEACHER, NAME_CLASS)
        check("重置后教师查看状态 not_started", code == 200 and (j.get("data") or {}).get("status") == "not_started", j)
        time.sleep(0.05)
        code, j = start_attempt(tokens[NAME_CLASS])
        d = j.get("data") or {}
        check("重置后学生可重新 start（新 startedAt）",
              code == 200 and d.get("status") == "in_progress" and
              d.get("startedAt") != class_expired_start and d.get("score") is None, j)

        code, j = call("POST", "/api/lab/exam-attempt/reset", {"step": STEP, "student": NAME_ZHANG}, TEACHER)
        check("重置 submitted 张三成功", code == 200 and j.get("ok"), j)
        code, j = get_attempt(tokens[NAME_ZHANG])
        d = j.get("data") or {}
        check("张三重置后 GET 变为 not_started（无成绩/备注）",
              code == 200 and d.get("status") == "not_started" and d.get("score") is None and
              d.get("submittedAt") is None and d.get("teacherRemark") == "", j)
        time.sleep(0.05)
        code, j = start_attempt(tokens[NAME_ZHANG])
        d = j.get("data") or {}
        check("张三重置后可重新 start",
              code == 200 and d.get("status") == "in_progress" and
              d.get("startedAt") != (now - DURATION - 3000), j)

        code, j = call("POST", "/api/lab/exam-attempt/reset", {"step": STEP, "student": "不存在学生"}, TEACHER)
        check("重置不存在学生 → 404", code == 404, (code, j))

        # 审计日志（可选表）已记录操作
        conn = sqlite3.connect(str(db_path), timeout=5)
        try:
            actions = {r[0] for r in conn.execute("SELECT DISTINCT action FROM lab_exam_attempt_log")}
        finally:
            conn.close()
        check("attempt 审计日志含 start/submit/modify/reset",
              {"start", "submit", "modify", "reset"}.issubset(actions), actions)

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
