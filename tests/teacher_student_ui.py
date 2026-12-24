# -*- coding: utf-8 -*-
"""教师后台学生添加/CSV 导入 + 学生详情页正规化 Playwright 回归测试（自包含临时服务）。

覆盖：
  - 单条表单添加（姓名/学号/班级）成功并在列表显示学号、班级；
  - 重复学号错误在页面展示；
  - CSV 模板下载（UTF-8 BOM/表头/示例）、格式说明、文件读入、导入结果统计与错误明细；
  - 学生详情页新版浅色管理后台结构、核心分区/按钮/星级保存/弹窗；
  - 两页无 JS 运行时错误；截图保存到 /tmp/opencode/。

用法：
  python3 tests/teacher_student_ui.py
"""
import json
import os
import re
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
    tmp = Path(tempfile.mkdtemp(prefix="teacher-student-ui-"))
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
    shutil.copy2(ROOT / "public" / "teacher.html", public / "teacher.html")
    shutil.copy2(ROOT / "public" / "student_detail.html", public / "student_detail.html")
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

        from playwright.sync_api import sync_playwright
        chrome = os.environ.get(
            "CHROME", "/home/lee/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome")
        exe = chrome if os.path.exists(chrome) else None
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=exe, args=["--no-sandbox"])
            context = browser.new_context(
                viewport={"width": 1440, "height": 900}, accept_downloads=True)
            page = context.new_page()
            page_errors = []
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.add_init_script(
                "sessionStorage.setItem('token', %s); sessionStorage.setItem('role', 'teacher');"
                % json.dumps(TEACHER))
            page.goto(BASE + "/textbook/admin")
            page.wait_for_selector("#addName")
            page.wait_for_function(
                "() => document.getElementById('tableContainer').innerText.indexOf('暂无学生') < 0")

            # 1. 单条表单添加带学号/班级学生
            page.fill("#addName", "UI学生甲")
            page.fill("#addStudentId", "2025701")
            page.fill("#addClassName", "工网25C1")
            with page.expect_response(
                    lambda r: r.url.endswith("/api/teacher/students") and
                    r.request.method == "POST", timeout=10000) as resp_info:
                page.click("#btnAddStudent")
            add_res = resp_info.value.json()
            page.wait_for_function(
                "() => document.getElementById('tableContainer').innerText.includes('UI学生甲')")
            table_text = page.inner_text("#tableContainer")
            check("教师页单条添加带学号/班级成功",
                  add_res.get("ok") and add_res.get("added") == ["UI学生甲"] and
                  "UI学生甲" in table_text and "2025701" in table_text and
                  "工网25C1" in table_text and
                  "新增 1 人" in page.inner_text("#batchResult"), add_res)
            check("添加成功后单条表单已清空",
                  page.input_value("#addName") == "" and
                  page.input_value("#addStudentId") == "" and
                  page.input_value("#addClassName") == "")

            # 2. 重复学号错误展示
            page.fill("#addName", "UI学生乙")
            page.fill("#addStudentId", "2025701")
            page.fill("#addClassName", "工网25C1")
            with page.expect_response(
                    lambda r: r.url.endswith("/api/teacher/students") and
                    r.request.method == "POST", timeout=10000) as resp_info:
                page.click("#btnAddStudent")
            dup_res = resp_info.value.json()
            page.wait_for_function(
                "() => document.getElementById('batchResult').innerText.includes('学号')")
            check("重复学号错误在页面展示",
                  bool(dup_res.get("errors")) and
                  "学号" in page.inner_text("#batchResult") and
                  "错误 1 个" in page.inner_text("#batchResult"),
                  {"resp": dup_res, "text": page.inner_text("#batchResult")})
            page.fill("#addName", "123")
            page.fill("#addName", "")  # clear invalid-name draft not needed

            # 3. CSV 导入弹窗：格式说明、模板下载、文件读入、导入结果与错误明细
            page.click("text=CSV 批量导入")
            page.wait_for_selector("#importModal.show")
            modal_text = page.inner_text("#importModal")
            check("CSV 弹窗格式说明完整",
                  "UTF-8" in modal_text and "姓名" in modal_text and "学号" in modal_text and
                  "班级" in modal_text and "双引号" in modal_text and "空行" in modal_text and
                  "更新" in modal_text and "已存在" in modal_text and
                  "张三,2025001,工网25C1" in modal_text and "李四,,工网25C1" in modal_text,
                  modal_text[:500])
            with page.expect_download(timeout=10000) as dl_info:
                page.click("text=下载 CSV 模板")
            dl = dl_info.value
            dl_path = Path(dl.path())
            raw_tpl = dl_path.read_bytes()
            check("下载 CSV 模板：文件名/BOM/表头/示例",
                  dl.suggested_filename == "学生导入模板.csv" and
                  raw_tpl.startswith(b"\xef\xbb\xbf") and
                  "姓名,学号,班级" in raw_tpl.decode("utf-8-sig") and
                  "张三,2025001,工网25C1" in raw_tpl.decode("utf-8-sig") and
                  "李四,,工网25C1" in raw_tpl.decode("utf-8-sig"),
                  (dl.suggested_filename, raw_tpl[:80]))

            csv_path = tmp / "ui_import.csv"
            csv_path.write_text(
                "\ufeff姓名,学号,班级\r\nCSV学生甲,2025702,工网25C1\r\nCSV学生乙,,工网25C1\r\n坏学号,123,工网25C1\r\n",
                encoding="utf-8")
            page.set_input_files("#csvFileInput", str(csv_path))
            page.wait_for_function(
                "() => document.getElementById('csvInput').value.indexOf('CSV学生甲') >= 0")
            check("选择 CSV 文件自动读入文本框",
                  "CSV学生乙" in page.input_value("#csvInput"))
            with page.expect_response(
                    lambda r: r.url.endswith("/api/teacher/students/import") and
                    r.request.method == "POST", timeout=10000) as resp_info:
                page.click("#importModal .modal-actions .btn.primary")
            imp_res = resp_info.value.json()
            page.wait_for_function(
                "() => document.getElementById('importResult').innerText.includes('新增 2 人')")
            imp_text = page.inner_text("#importResult")
            page.wait_for_function(
                "() => document.getElementById('tableContainer').innerText.includes('CSV学生甲')")
            check("CSV 导入结果统计与错误明细展示",
                  imp_res.get("ok") and sorted(imp_res.get("added") or []) == ["CSV学生乙", "CSV学生甲"] and
                  len(imp_res.get("errors") or []) == 1 and
                  "新增 2 人" in imp_text and "错误 1 个" in imp_text and
                  "学号需为 6–20 位数字" in imp_text, {"resp": imp_res, "text": imp_text})
            check("CSV 导入学生出现在列表（学号/班级可见）",
                  "CSV学生甲" in page.inner_text("#tableContainer") and
                  "2025702" in page.inner_text("#tableContainer"))
            page.click("#importModal .modal-actions .btn:not(.primary)")
            page.wait_for_function("() => !document.getElementById('importModal').classList.contains('show')")
            page.screenshot(path="/tmp/opencode/teacher_student_manage.png", full_page=True)

            # 4. 学生详情页改版
            page.goto(BASE + "/student_detail.html?name=" + urllib.parse.quote("UI学生甲"))
            page.wait_for_selector("#levelList .level-card")
            page.wait_for_function("() => document.getElementById('sName').innerText === 'UI学生甲'")
            detail_text = page.inner_text("body")
            body_font = page.evaluate("() => getComputedStyle(document.body).fontSize")
            body_bg = page.evaluate("() => getComputedStyle(document.body).backgroundColor")
            check("学生详情页浅色正式风格与紧凑字号",
                  body_bg == "rgb(243, 245, 248)" and body_font == "13px",
                  (body_bg, body_font))
            check("学生详情页顶部导航与基本信息完整",
                  "返回教师后台" in detail_text and "学生详情" in detail_text and
                  "UI学生甲" in detail_text and "2025701" in page.inner_text("header") and
                  "工网25C1" in page.inner_text("header") and
                  "最近登录" in page.inner_text("header") and
                  "密码状态" in page.inner_text("header") and
                  page.inner_text("#sRank") != "—" and
                  all(page.inner_text(i) for i in ["#stXp", "#stPct", "#stDone", "#stLv", "#stAch", "#stLogin", "#stCoins", "#stStreak"]),
                  {"header": page.inner_text("header"), "meta": page.inner_text("#sMeta")})
            check("学生详情页核心分区与原有操作按钮齐全",
                  "学习进度" in detail_text and "成就" in detail_text and "操作" in detail_text and
                  page.locator("#levelList .level-card").count() > 0 and
                  page.locator("#achGrid .ach").count() > 0 and
                  all(page.locator(i).count() == 1 for i in
                      ["#btnAward", "#btnSave", "#btnPw", "#btnPwReset", "#btnReset"]))
            check("学生详情页无旧游戏化 emoji/深色主题残留",
                  not any(ch in detail_text for ch in ["🎖", "💾", "🔑", "🔓", "⟳", "🏅", "✅", "🌶"]),
                  detail_text[:300])

            # 展开关卡、点击师评并保存
            page.locator("#levelList .level-card .lv-head").first.click()
            page.wait_for_selector("#levelList .lv-body.open .task-list li")
            check("关卡可展开显示任务列表",
                  page.locator("#levelList .lv-body.open .task-list li").count() > 0)
            page.locator('#levelList .level-card .stars[data-kind="teacher"] .star').nth(4).click()
            with page.expect_response(
                    lambda r: "/api/teacher/student/" in r.url and r.url.endswith("/grade") and
                    r.request.method == "PUT", timeout=10000) as resp_info:
                page.click("#btnSave")
            page.wait_for_function(
                "() => document.getElementById('toast').innerText.includes('师评已保存')",
                timeout=10000)
            check("星级点击 + 保存师评功能保留",
                  resp_info.value.status == 200 and
                  "师评已保存" in page.inner_text("#toast"), resp_info.value.status)
            page.wait_for_timeout(300)

            # 发放成就 / 设置密码弹窗
            page.click("#btnAward")
            page.wait_for_selector("#awardMask.show")
            check("发放成就弹窗可用",
                  page.locator("#awGrid .aw-item").count() >= 8 and
                  "发放成就" in page.inner_text("#awardMask"))
            page.click("#awCancel")
            page.click("#btnPw")
            page.wait_for_selector("#modalMask.show")
            check("设置密码弹窗可用",
                  page.inner_text("#modalTitle") == "设置密码" and
                  page.input_value("#modalInput") == "")
            page.click("#modalCancel")
            page.screenshot(path="/tmp/opencode/student_detail_new.png", full_page=True)

            check("教师页/学生详情页全程无 JS 运行时错误", not page_errors, page_errors)
            browser.close()

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
