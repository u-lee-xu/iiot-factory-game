# -*- coding: utf-8 -*-
"""管理员登录教师后台 + 学生身份/资料编辑（教师页/详情页）Playwright 回归测试。

自包含临时服务/临时 DB/fixture。
覆盖：
  - teacher-login 账号默认 teacher，管理员学生账号（姓名）→ POST /api/login/admin → role=admin；
  - 管理员进入教师后台，列表显示身份列（管理员/普通用户/超级用户）；
  - 编辑学生弹窗（姓名只读、改学号/班级/身份）、重复学号错误展示、保存刷新；
  - 学生详情页管理员可进入、身份徽标、编辑身份信息弹窗保存刷新；
  - 原学生新增/CSV 模板/考试管理入口仍在；无 JS 运行时错误；截图 /tmp/opencode/。

用法：
  python3 tests/teacher_admin_ui.py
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
FIXTURE_ALL = Path(__file__).resolve().parent / "fixtures" / "exam-access-all.json"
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
    tmp = Path(tempfile.mkdtemp(prefix="teacher-admin-ui-"))
    for f in ROOT.glob("*.js"):
        shutil.copy2(f, tmp / f.name)
    shutil.copy2(ROOT / "package.json", tmp / "package.json")
    shutil.copytree(ROOT / "routes", tmp / "routes")
    os.symlink(ROOT / "node_modules", tmp / "node_modules")
    (tmp / "data").mkdir()
    if (ROOT / "data" / "game-content.json").exists():
        shutil.copy2(ROOT / "data" / "game-content.json", tmp / "data" / "game-content.json")
    public = tmp / "public"
    labs = public / "textbook" / "labs"
    labs.mkdir(parents=True)
    shutil.copy2(FIXTURE_ALL, labs / "all.json")
    for name in ("teacher.html", "student_detail.html", "teacher-login.html"):
        shutil.copy2(ROOT / "public" / name, public / name)
    (public / "index.html").write_text("<html></html>", encoding="utf-8")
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


def main():
    global BASE, TEACHER
    tmp = prepare_temp_app()
    proc = log_f = None
    try:
        proc, BASE, log_f, log_path = start_server(tmp)
        code, j = call("POST", "/api/login", {"name": "teacher", "password": "admin123"})
        TEACHER = j.get("token")
        if not (code == 200 and TEACHER):
            print("教师登录失败", code, j, file=sys.stderr)
            return 2
        code, j = call("POST", "/api/teacher/students", {"students": [
            {"name": "管理员甲", "studentId": "2025801", "className": "平台班"},
            {"name": "待编辑生", "studentId": "2025802", "className": "工网25C1"},
        ]}, TEACHER)
        if not (code == 200 and j.get("ok") and len(j.get("added") or []) == 2):
            print("创建学生失败", code, j, file=sys.stderr)
            return 2
        code, j = call("PUT", "/api/teacher/student/" + urllib.parse.quote("管理员甲") + "/profile",
                       {"userRole": "admin"}, TEACHER)
        if not (code == 200 and j.get("ok")):
            print("设置管理员失败", code, j, file=sys.stderr)
            return 2

        from playwright.sync_api import sync_playwright
        chrome = os.environ.get(
            "CHROME", "/home/lee/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome")
        exe = chrome if os.path.exists(chrome) else None
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=exe, args=["--no-sandbox"])
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page_errors = []
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.on("dialog", lambda d: d.accept())

            # 1. teacher-login：管理员账号登录
            page.goto(BASE + "/textbook/admin/login")
            page.wait_for_selector("#account")
            check("教师登录页默认账号 teacher 且为正规简洁表单",
                  page.input_value("#account") == "teacher" and
                  page.locator("#pw").count() == 1 and
                  "教师后台" in page.inner_text("body"))
            page.fill("#account", "管理员甲")
            page.fill("#pw", "123456")
            with page.expect_response(
                    lambda r: r.url.endswith("/api/login/admin") and r.request.method == "POST",
                    timeout=10000) as resp_info:
                page.click("#btn")
            login_status = resp_info.value.status
            page.wait_for_url("**/textbook/admin")
            page.wait_for_selector("#addName")
            role_saved = page.evaluate("() => ({role: sessionStorage.getItem('role'), name: sessionStorage.getItem('name'), token: sessionStorage.getItem('token')})")
            code, me = call("GET", "/api/me", token=role_saved.get("token"))
            check("管理员学生通过 /textbook/admin/login 登录成功（role=admin）",
                  login_status == 200 and role_saved.get("role") == "admin" and
                  role_saved.get("name") == "管理员甲" and
                  code == 200 and me.get("role") == "admin" and
                  (me.get("data") or {}).get("userRole") == "admin",
                  {"status": login_status, "role_saved": role_saved, "me": me})
            page.wait_for_function(
                "() => document.getElementById('tableContainer').innerText.includes('待编辑生')")

            # 2. 学生列表身份列 + 编辑弹窗
            table_text = page.inner_text("#tableContainer")
            check("学生列表包含身份列并显示 管理员/普通用户",
                  "身份" in table_text and "管理员" in table_text and "普通用户" in table_text, table_text[:500])
            page.locator('#tableContainer tr:has(td:text-is("待编辑生")) [data-action="edit"]').click()
            page.wait_for_selector("#studentEditModal.show")
            check("编辑弹窗姓名只读不可改、原信息回显",
                  page.is_disabled("#editStudentName") and
                  page.input_value("#editStudentName") == "待编辑生" and
                  page.input_value("#editStudentId") == "2025802" and
                  page.input_value("#editClassName") == "工网25C1" and
                  page.input_value("#editUserRole") == "user")
            page.fill("#editStudentId", "2025899")
            page.fill("#editClassName", "机电25D1")
            page.select_option("#editUserRole", "super")
            with page.expect_response(
                    lambda r: "/api/teacher/student/" in r.url and r.url.endswith("/profile") and
                    r.request.method == "PUT", timeout=10000) as resp_info:
                page.click("#studentEditSaveBtn")
            prof_res = resp_info.value.json()
            page.wait_for_function(
                "() => !document.getElementById('studentEditModal').classList.contains('show')")
            page.wait_for_function(
                "() => document.getElementById('tableContainer').innerText.includes('2025899')")
            t2 = page.inner_text("#tableContainer")
            check("教师页编辑弹窗保存学号/班级/身份成功并刷新列表",
                  prof_res.get("ok") and (prof_res.get("data") or {}).get("studentId") == "2025899" and
                  (prof_res.get("data") or {}).get("className") == "机电25D1" and
                  (prof_res.get("data") or {}).get("userRole") == "super" and
                  "2025899" in t2 and "机电25D1" in t2 and "超级用户" in t2, prof_res)

            # 重复学号错误展示
            page.locator('#tableContainer tr:has(td:text-is("待编辑生")) [data-action="edit"]').click()
            page.wait_for_selector("#studentEditModal.show")
            page.fill("#editStudentId", "2025801")
            with page.expect_response(
                    lambda r: "/api/teacher/student/" in r.url and r.url.endswith("/profile") and
                    r.request.method == "PUT", timeout=10000) as resp_info:
                page.click("#studentEditSaveBtn")
            dup_resp = resp_info.value.json()
            page.wait_for_function(
                "() => document.getElementById('studentEditError').innerText.includes('学号')")
            check("重复学号保存错误在弹窗展示（409）",
                  dup_resp.get("ok") is False and
                  "学号" in page.inner_text("#studentEditError") and
                  page.locator("#studentEditModal.show").count() == 1, dup_resp)
            page.click("#studentEditModal .modal-close")
            page.wait_for_function(
                "() => !document.getElementById('studentEditModal').classList.contains('show')")

            # 3. 原学生新增 / CSV 导入 / 考试管理入口回归（管理员账号可用）
            check("管理员账号仍可使用原学生新增/考试管理入口",
                  page.locator("#addName").count() == 1 and
                  page.locator("#btnAddStudent").count() == 1 and
                  page.locator("#examAccessSection").count() == 1 and
                  page.locator("#examOpenBtn").count() == 1 and
                  page.locator("#examAttemptExportBtn").count() == 1)
            page.click("text=CSV 批量导入")
            page.wait_for_selector("#importModal.show")
            check("管理员账号可打开 CSV 导入弹窗并看到模板下载",
                  page.locator("text=下载 CSV 模板").count() == 1 and
                  "UTF-8" in page.inner_text("#importModal"))
            page.click("#importModal .modal-actions .btn:not(.primary)")
            page.screenshot(path="/tmp/opencode/admin_teacher_page.png", full_page=True)

            # 4. 学生详情页（admin 身份可进入 + 编辑身份信息）
            page.goto(BASE + "/student_detail.html?name=" + urllib.parse.quote("待编辑生"))
            page.wait_for_selector("#levelList .level-card")
            page.wait_for_function("() => document.getElementById('sName').innerText === '待编辑生'")
            detail_text = page.inner_text("body")
            check("管理员可进入学生详情页并显示超级用户徽标",
                  "待编辑生" in page.inner_text("header") and
                  "2025899" in page.inner_text("header") and
                  "机电25D1" in page.inner_text("header") and
                  page.inner_text("#sRole") == "超级用户" and
                  "编辑身份信息" in detail_text and
                  all(page.locator(i).count() == 1 for i in
                      ["#btnAward", "#btnSave", "#btnEditProfile", "#btnPw", "#btnPwReset", "#btnReset"]),
                  {"role": page.inner_text("#sRole"), "header": page.inner_text("header")})
            page.click("#btnEditProfile")
            page.wait_for_selector("#profileMask.show")
            check("详情页编辑身份弹窗：姓名只读、信息回显",
                  page.is_disabled("#profileName") and
                  page.input_value("#profileName") == "待编辑生" and
                  page.input_value("#profileStudentId") == "2025899" and
                  page.input_value("#profileClassName") == "机电25D1" and
                  page.input_value("#profileUserRole") == "super")
            page.fill("#profileStudentId", "2025898")
            page.fill("#profileClassName", "工网25C1")
            page.select_option("#profileUserRole", "admin")
            with page.expect_response(
                    lambda r: "/api/teacher/student/" in r.url and r.url.endswith("/profile") and
                    r.request.method == "PUT", timeout=10000) as resp_info:
                page.click("#profileSave")
            detail_prof = resp_info.value.json()
            page.wait_for_function(
                "() => !document.getElementById('profileMask').classList.contains('show')")
            page.wait_for_function(
                "() => document.getElementById('sRole').innerText === '管理员'")
            check("详情页编辑身份保存成功并刷新（管理员/学号/班级）",
                  detail_prof.get("ok") and
                  (detail_prof.get("data") or {}).get("userRole") == "admin" and
                  (detail_prof.get("data") or {}).get("studentId") == "2025898" and
                  (detail_prof.get("data") or {}).get("className") == "工网25C1" and
                  page.inner_text("#sRole") == "管理员" and
                  "2025898" in page.inner_text("#sMeta") and
                  "工网25C1" in page.inner_text("#sMeta"), detail_prof)
            page.screenshot(path="/tmp/opencode/admin_student_detail.png", full_page=True)
            check("管理员后台/详情页全程无 JS 运行时错误", not page_errors, page_errors)
            browser.close()

        # API 复核最终详情 userRole=admin
        code, j = call("GET", "/api/teacher/student/" + urllib.parse.quote("待编辑生"), token=TEACHER)
        check("服务端最终待编辑生 userRole=admin/2025898/工网25C1",
              code == 200 and (j.get("data") or {}).get("userRole") == "admin" and
              (j.get("data") or {}).get("studentId") == "2025898" and
              (j.get("data") or {}).get("className") == "工网25C1", j)
        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
