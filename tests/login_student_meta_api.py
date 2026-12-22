# -*- coding: utf-8 -*-
"""登录 / /api/me 返回学生学号/班级回归测试。

前置：
  - 平台服务运行在 SERVER（默认 http://127.0.0.1:3000），使用临时/测试库
  - 环境变量 TEACHER_PASSWORD：教师密码（默认 admin123，适用于临时 fresh DB）
用法：
  SERVER=http://127.0.0.1:3100 TEACHER_PASSWORD=admin123 python3 tests/login_student_meta_api.py
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get("SERVER", "http://127.0.0.1:3000").rstrip("/")
TEACHER_PW = os.environ.get("TEACHER_PASSWORD", "admin123")
STAMP = str(int(time.time() * 1000))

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


def main():
    name_a = "登录学号甲_" + STAMP
    name_b = "登录学号乙_" + STAMP
    sid_a = "2025001"
    cls_a = "工网25C1"
    sid_b = "2025002"
    cls_b = "工网25C2"

    code, j = call("POST", "/api/login", {"name": "teacher", "password": TEACHER_PW})
    check("教师登录成功", code == 200 and j.get("ok") and j.get("role") == "teacher" and bool(j.get("token")), (code, j))
    teacher = j.get("token")
    if not teacher:
        return 2
    check("教师登录响应未新增学生 data 字段", "data" not in j or not isinstance(j.get("data"), dict) or "studentId" not in j.get("data", {}), j)

    code, j = call("POST", "/api/teacher/students", {"students": [
        {"name": name_a, "studentId": sid_a, "className": cls_a},
        {"name": name_b, "studentId": "", "className": ""},
    ]}, teacher)
    if not (code == 200 and j.get("ok")):
        print("创建测试学生失败:", code, j, file=sys.stderr)
        return 2
    try:
        # 按姓名登录（有学号/班级）
        code, j = call("POST", "/api/login", {"name": name_a, "password": "123456"})
        d = j.get("data") or {}
        check("学生按姓名登录返回 data.studentId/className",
              code == 200 and d.get("name") == name_a and d.get("studentId") == sid_a and d.get("className") == cls_a and
              "check" in d and "stars" in d, j)
        token_a = j.get("token")

        # 按学号登录，返回相同 data 字段
        code, j = call("POST", "/api/login", {"name": sid_a, "password": "123456"})
        d = j.get("data") or {}
        check("学生按学号登录返回 data.studentId/className",
              code == 200 and d.get("name") == name_a and d.get("studentId") == sid_a and d.get("className") == cls_a, j)
        token_a2 = j.get("token")

        # /api/me（按学号登录后的 token）
        code, j = call("GET", "/api/me", token=token_a2)
        d = j.get("data") or {}
        check("GET /api/me 返回 data.studentId/className",
              code == 200 and j.get("role") == "student" and d.get("name") == name_a and
              d.get("studentId") == sid_a and d.get("className") == cls_a and "check" in d and "stars" in d, j)

        # 空字段账号返回 ''
        code, j = call("POST", "/api/login", {"name": name_b, "password": "123456"})
        d = j.get("data") or {}
        check("空学号/班级登录返回空字符串",
              code == 200 and d.get("studentId") == "" and d.get("className") == "", j)
        token_b = j.get("token")
        code, j = call("GET", "/api/me", token=token_b)
        d = j.get("data") or {}
        check("空学号/班级 /me 返回空字符串",
              code == 200 and d.get("studentId") == "" and d.get("className") == "", j)

        # 补写学号/班级后，旧 token 的 /me 读取最新记录
        code, j = call("POST", "/api/teacher/students", {"students": [
            {"name": name_b, "studentId": sid_b, "className": cls_b},
        ]}, teacher)
        check("补写空学号/班级", code == 200 and j.get("ok"), (code, j))
        code, j = call("GET", "/api/me", token=token_b)
        d = j.get("data") or {}
        check("/me 读取最新 studentId/className",
              code == 200 and d.get("studentId") == sid_b and d.get("className") == cls_b, j)

        # 教师 /me 不回归
        code, j = call("GET", "/api/me", token=teacher)
        check("教师 /me 不回归",
              code == 200 and j.get("role") == "teacher" and j.get("name") == "teacher" and "data" not in j, j)

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        for n in (name_a, name_b):
            call("DELETE", "/api/teacher/student/" + urllib.parse.quote(n), token=teacher)


if __name__ == "__main__":
    sys.exit(main())
