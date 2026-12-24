# -*- coding: utf-8 -*-
"""教师后台学生添加/CSV 导入 API 回归测试（自包含临时服务）。

覆盖：
  - 单条带学号/班级新增、单条无学号/班级新增、顶层单条兼容；
  - 同名补充/更新学号班级；
  - 学号格式错误、重复学号、班级过长、公式前缀等错误返回；
  - CSV 导入带 BOM、三列/两列/仅姓名、表头大小写/英文兼容、空行忽略、带引号字段；
  - POST /students 仍兼容 names 批量添加。

用法：
  python3 tests/teacher_student_admin_api.py
"""
import json
import os
import shutil
import socket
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
    tmp = Path(tempfile.mkdtemp(prefix="teacher-student-api-"))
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


def list_students(token):
    code, j = call("GET", "/api/teacher/students", token=token)
    rows = j.get("data") or []
    return {r["name"]: r for r in rows}


def main():
    global BASE, TEACHER
    tmp = prepare_temp_app()
    proc = log_f = None
    try:
        proc, BASE, log_f, log_path = start_server(tmp)
        code, j = call("POST", "/api/login", {"name": "teacher", "password": "admin123"})
        TEACHER = j.get("token")
        check("教师登录成功", code == 200 and bool(TEACHER), (code, j))
        if not TEACHER:
            return 2

        # 1. 单条带学号/班级新增
        code, j = call("POST", "/api/teacher/students", {
            "students": [{"name": "测试甲", "studentId": "2025601", "className": "工网25C1"}]
        }, TEACHER)
        check("单条带学号/班级新增成功",
              code == 200 and j.get("added") == ["测试甲"] and j.get("errors") == [], j)
        by = list_students(TEACHER)
        s = by.get("测试甲") or {}
        check("列表返回新生学号/班级",
              s.get("studentId") == "2025601" and s.get("className") == "工网25C1", s)

        # 2. 无学号/班级仍可新增
        code, j = call("POST", "/api/teacher/students", {"students": [{"name": "无学号生"}]}, TEACHER)
        check("无学号/班级也可新增", code == 200 and j.get("added") == ["无学号生"], j)
        s = list_students(TEACHER).get("无学号生") or {}
        check("无学号/班级存空串", s.get("studentId") == "" and s.get("className") == "", s)

        # 3. 顶层单条兼容
        code, j = call("POST", "/api/teacher/students", {
            "name": "顶层单条", "studentId": "2025602", "className": "机电25D1"
        }, TEACHER)
        check("顶层单条 {name,studentId,className} 兼容",
              code == 200 and j.get("added") == ["顶层单条"], j)
        s = list_students(TEACHER).get("顶层单条") or {}
        check("顶层单条学号/班级已写入",
              s.get("studentId") == "2025602" and s.get("className") == "机电25D1", s)

        # 4. 旧 names 批量仍兼容
        code, j = call("POST", "/api/teacher/students", {"names": ["批量一", "批量二"]}, TEACHER)
        check("旧 names 批量添加仍兼容",
              code == 200 and j.get("added") == ["批量一", "批量二"], j)

        # 5. 同名补充学号/班级；相同信息视为已存在；非空且不同按既有逻辑报冲突
        code, j = call("POST", "/api/teacher/students", {"students": [{"name": "待补全"}]}, TEACHER)
        check("待补全学生先仅姓名创建", code == 200 and j.get("added") == ["待补全"], j)
        code, j = call("POST", "/api/teacher/students", {
            "students": [{"name": "待补全", "studentId": "2025605", "className": "工网25C2"}]
        }, TEACHER)
        check("同名补充学号/班级成功", code == 200 and j.get("updated") == ["待补全"], j)
        s = list_students(TEACHER).get("待补全") or {}
        check("补充后列表学号/班级已写入",
              s.get("studentId") == "2025605" and s.get("className") == "工网25C2", s)
        code, j = call("POST", "/api/teacher/students", {
            "students": [{"name": "待补全", "studentId": "2025605", "className": "工网25C2"}]
        }, TEACHER)
        check("相同信息重复提交记为已存在", code == 200 and j.get("exists") == ["待补全"], j)
        code, j = call("POST", "/api/teacher/students", {
            "students": [{"name": "待补全", "studentId": "2025605", "className": "工网25C3"}]
        }, TEACHER)
        errs = j.get("errors") or []
        check("已有班级不同则返回冲突错误（不静默覆盖）",
              code == 200 and len(errs) == 1 and "班级已存在且与当前值不同" in errs[0], j)

        # 6. 校验错误：学号格式、重复学号、班级过长、公式前缀
        code, j = call("POST", "/api/teacher/students", {
            "students": [{"name": "坏学号", "studentId": "123", "className": ""}]
        }, TEACHER)
        errs = j.get("errors") or []
        check("学号格式错误返回错误信息",
              code == 200 and j.get("added") == [] and len(errs) == 1 and "学号需为 6–20 位数字" in errs[0], j)
        code, j = call("POST", "/api/teacher/students", {
            "students": [{"name": "重复学号", "studentId": "2025601", "className": "工网25C1"}]
        }, TEACHER)
        errs = j.get("errors") or []
        check("重复学号返回占用错误",
              code == 200 and j.get("added") == [] and len(errs) == 1 and ("学号" in errs[0] and ("占用" in errs[0] or "存在" in errs[0])), j)
        code, j = call("POST", "/api/teacher/students", {
            "students": [{"name": "长班级", "studentId": "", "className": "班" * 33}]
        }, TEACHER)
        errs = j.get("errors") or []
        check("班级过长返回错误", code == 200 and j.get("added") == [] and "班级过长" in (errs[0] if errs else ""), j)
        code, j = call("POST", "/api/teacher/students", {
            "students": [{"name": "=公式名", "studentId": "", "className": ""}]
        }, TEACHER)
        errs = j.get("errors") or []
        check("姓名公式前缀被拒", code == 200 and j.get("added") == [] and "公式字符" in (errs[0] if errs else ""), j)

        # 7. CSV 导入：BOM + 三列 + 空行
        csv_text = "\ufeff姓名,学号,班级\r\nCSV甲,2025603,工网25C1\r\n\r\nCSV乙,,工网25C1\r\n"
        code, j = call("POST", "/api/teacher/students/import", {"csv": csv_text}, TEACHER)
        check("CSV BOM + 三列 + 空行导入成功（新增2人）",
              code == 200 and sorted(j.get("added") or []) == ["CSV乙", "CSV甲"] and j.get("errors") == [], j)
        by = list_students(TEACHER)
        check("CSV 导入学生学号/班级正确",
              (by.get("CSV甲") or {}).get("studentId") == "2025603" and
              (by.get("CSV甲") or {}).get("className") == "工网25C1" and
              (by.get("CSV乙") or {}).get("studentId") == "" and
              (by.get("CSV乙") or {}).get("className") == "工网25C1",
              {"甲": by.get("CSV甲"), "乙": by.get("CSV乙")})

        # 8. CSV 表头英文/列顺序不限 + 引号包裹
        csv_en = 'name,class_name,student_id\r\n"CSV,丙",机电25D1,2025604\r\n'
        code, j = call("POST", "/api/teacher/students/import", {"csv": csv_en}, TEACHER)
        check("CSV 英文表头/列顺序不限/引号包裹成功",
              code == 200 and j.get("added") == ["CSV,丙"], j)
        s = list_students(TEACHER).get("CSV,丙") or {}
        check("CSV 引号字段姓名与学号班级正确",
              s.get("studentId") == "2025604" and s.get("className") == "机电25D1", s)

        # 9. CSV 仅姓名（旧格式）+ BOM、小写 name
        code, j = call("POST", "/api/teacher/students/import", {"csv": "\ufeff姓名\r\n仅姓名生\r\n"}, TEACHER)
        check("CSV 仅姓名旧格式（带 BOM）成功",
              code == 200 and j.get("added") == ["仅姓名生"], j)
        code, j = call("POST", "/api/teacher/students/import", {"csv": "\ufeffname\r\n英文头生\r\n"}, TEACHER)
        check("CSV name 表头（带 BOM）成功",
              code == 200 and j.get("added") == ["英文头生"], j)

        # 10. CSV 错误行与表头错误
        csv_bad = "\ufeff姓名,学号,班级\r\n坏CSV,123,工网25C1\r\n重复CSV,2025603,工网25C1\r\n"
        code, j = call("POST", "/api/teacher/students/import", {"csv": csv_bad}, TEACHER)
        errs = j.get("errors") or []
        check("CSV 错误行汇总返回（学号格式 + 重复学号）",
              code == 200 and j.get("added") == [] and len(errs) == 2 and
              any("学号需为 6–20 位数字" in e for e in errs) and
              any("重复" in e or "占用" in e or "存在" in e for e in errs), errs)
        code, j = call("POST", "/api/teacher/students/import", {"csv": "foo,bar\r\nA,B\r\n"}, TEACHER)
        check("CSV 缺少姓名表头 → 400 提示",
              code == 400 and "姓名" in (j.get("error") or ""), (code, j))

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
