# -*- coding: utf-8 -*-
"""教师后台「期末实操考试」管理区 Playwright 回归测试（自包含临时服务）。

覆盖：
  - 整体正规化后主要按钮可用、无 emoji 标题、字号更紧凑；
  - 一键开放/关闭考试、开放班级保存、状态刷新；
  - 学生成绩列表加载（默认工网25C1）、查看评分结果表、修改成绩（实时合计/保存）、
    重置考试、导出 CSV 按钮；
  - 全程无 JS 运行时错误。

用法：
  python3 tests/teacher_exam_admin_ui.py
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
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "exam-access-all.json"
STEP = "final-exam-practical"
BASE = ""
TEACHER = ""
ZHANG_TOKEN = ""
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
    tmp = Path(tempfile.mkdtemp(prefix="teacher-exam-ui-"))
    for f in ROOT.glob("*.js"):
        shutil.copy2(f, tmp / f.name)
    shutil.copy2(ROOT / "package.json", tmp / "package.json")
    shutil.copytree(ROOT / "routes", tmp / "routes")
    os.symlink(ROOT / "node_modules", tmp / "node_modules")
    (tmp / "data").mkdir()
    labs = tmp / "public" / "textbook" / "labs"
    labs.mkdir(parents=True)
    shutil.copy2(FIXTURE, labs / "all.json")
    shutil.copy2(ROOT / "public" / "teacher.html", tmp / "public" / "teacher.html")
    # 其它页面占位，避免跳转检查 404；本轮只测教师页
    (tmp / "public" / "index.html").write_text("<html></html>", encoding="utf-8")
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


def main():
    global BASE, TEACHER, ZHANG_TOKEN
    tmp = prepare_temp_app()
    proc = log_f = None
    try:
        proc, BASE, log_f, log_path = start_server(tmp)
        code, j = login("teacher", "admin123")
        TEACHER = j.get("token")
        if not (code == 200 and TEACHER):
            print("教师登录失败", code, j, file=sys.stderr)
            return 2
        code, j = call("POST", "/api/teacher/students", {"students": [
            {"name": "张三", "studentId": "2025001", "className": "工网25C1"},
            {"name": "徐雯", "studentId": "2523161106", "className": "工网25C1"},
            {"name": "班外考生", "studentId": "2025401", "className": "机电25D1"},
        ]}, TEACHER)
        if not (code == 200 and j.get("ok")):
            print("创建学生失败", code, j, file=sys.stderr)
            return 2
        code, j = login("张三")
        ZHANG_TOKEN = j.get("token")
        if not (code == 200 and ZHANG_TOKEN):
            print("张三登录失败", code, j, file=sys.stderr)
            return 2

        # 预置数据：开放 → 张三开考并交卷 → 关闭（页面初始为关闭但有已交卷成绩）
        call("PUT", "/api/lab/exam-access/config", {"open": True}, TEACHER)
        code, j = call("POST", "/api/lab/exam-attempt/start", {"step": STEP}, ZHANG_TOKEN)
        if not (code == 200 and j.get("ok")):
            print("张三 start 失败", code, j, file=sys.stderr)
            return 2
        code, j = call("POST", "/api/lab/exam-attempt/submit", {
            "step": STEP, "reason": "manual", "groups": GROUPS, "items": ITEMS,
        }, ZHANG_TOKEN)
        if not (code == 200 and j.get("ok")):
            print("张三 submit 失败", code, j, file=sys.stderr)
            return 2
        code, j = call("PUT", "/api/lab/exam-access/config", {"open": False}, TEACHER)
        if not (code == 200 and j.get("ok")):
            print("关闭考试失败", code, j, file=sys.stderr)
            return 2

        from playwright.sync_api import sync_playwright
        chrome = os.environ.get(
            "CHROME", "/home/lee/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome")
        exe = chrome if os.path.exists(chrome) else None
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=exe, args=["--no-sandbox"])
            context = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
            page = context.new_page()
            page_errors = []
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.add_init_script(
                "sessionStorage.setItem('token', %s); sessionStorage.setItem('role', 'teacher');"
                % json.dumps(TEACHER))
            page.goto(BASE + "/textbook/admin")
            page.wait_for_selector("#examAccessSection")
            page.wait_for_function(
                "() => document.getElementById('examAccessStatus').innerText.includes('当前状态')")
            page.wait_for_function(
                "() => document.getElementById('examAttemptTable').innerText.includes('张三')")

            # UI 正规化与初始状态
            page.wait_for_timeout(300)
            body_font = page.evaluate("() => getComputedStyle(document.body).fontSize")
            table_font = page.evaluate(
                "() => { const td=document.querySelector('#examAttemptTable td'); return td?getComputedStyle(td).fontSize:''; }")
            body_text = page.inner_text("body")
            check("UI 正规化：正文 13px、表格 12px",
                  body_font == "13px" and table_font == "12px", (body_font, table_font))
            check("UI 正规化：无明显 emoji 装饰",
                  not any(ch in body_text for ch in ["📥", "📤", "📊", "📚", "📈", "🧩", "📝", "👁", "🐛", "🔐"]),
                  [ch for ch in ["📥", "📤", "📊", "📚", "📈", "🧩", "📝", "👁", "🐛", "🔐"] if ch in body_text])
            check("教师页主要区块仍存在（学生/沙盒/考试/问卷）",
                  "学生管理" in body_text and "沙盒成绩" in body_text and
                  "期末实操考试" in body_text and "课程问卷" in body_text)
            check("初始开放控制为已关闭且默认开放班级 工网25C1",
                  "已关闭" in page.inner_text("#examAccessStatus") and
                  "工网25C1" in page.input_value("#examAccessClasses"), page.inner_text("#examAccessStatus"))
            status0 = page.inner_text("#examAccessStatus")
            check("开放规则开关默认：班级未勾选、姓名/学号已勾选并显示生效范围",
                  (not page.is_checked("#examAccessClassesEnabled")) and
                  page.is_checked("#examAccessStudentsEnabled") and
                  page.is_checked("#examAccessStudentIdsEnabled") and
                  "姓名白名单：张三、徐雯（已启用）" in status0 and
                  "开放班级：工网25C1（工网应用25C1班）（未启用）" in status0, status0)
            check("初始成绩列表含张三已交卷、徐雯未开始",
                  "张三" in page.inner_text("#examAttemptTable") and
                  "已交卷" in page.inner_text("#examAttemptTable") and
                  "徐雯" in page.inner_text("#examAttemptTable") and
                  "未开始" in page.inner_text("#examAttemptTable"))
            check("默认班级筛选为工网25C1",
                  page.input_value("#examAttemptClassFilter") == "工网25C1")

            # 开放考试（保存当前勾选/内容并 open=true）
            with page.expect_response(
                    lambda r: r.url.endswith("/api/lab/exam-access/config") and
                    r.request.method == "PUT", timeout=10000) as resp_info:
                page.click("#examOpenBtn")
            saved = resp_info.value.json()
            page.wait_for_function(
                "() => document.getElementById('examAccessStatus').innerText.includes('已开放')")
            check("开放考试：PUT open=true + 保存当前规则 + 状态变为已开放",
                  saved.get("ok") and (saved.get("data") or {}).get("open") is True and
                  (saved.get("data") or {}).get("allowedClasses") == ["工网25C1"] and
                  (saved.get("data") or {}).get("allowedClassesEnabled") is False and
                  (saved.get("data") or {}).get("allowedStudentsEnabled") is True and
                  "已开放" in page.inner_text("#examAccessStatus"), saved)
            # 修改开放班级并勾选，再点击开放考试保存生效
            page.fill("#examAccessClasses", "工网25C1\n机电25D1")
            page.check("#examAccessClassesEnabled")
            with page.expect_response(
                    lambda r: r.url.endswith("/api/lab/exam-access/config") and
                    r.request.method == "PUT", timeout=10000) as resp_info:
                page.click("#examOpenBtn")
            saved_cls = resp_info.value.json()
            page.wait_for_function(
                "() => document.getElementById('examAccessClasses').value.includes('机电25D1')")
            page.wait_for_function(
                "() => document.getElementById('examAccessStatus').innerText.includes('已生效规则')")
            check("开放考试保存开放班级（逗号/换行）并勾选开关生效",
                  saved_cls.get("ok") and
                  (saved_cls.get("data") or {}).get("allowedClasses") == ["工网25C1", "机电25D1"] and
                  (saved_cls.get("data") or {}).get("allowedClassesEnabled") is True and
                  (saved_cls.get("data") or {}).get("allowedStudentsEnabled") is True and
                  "已生效规则（任一命中即可）" in page.inner_text("#examAccessStatus"), saved_cls)

            # 查看评分结果表
            with page.expect_response(
                    lambda r: "/api/lab/exam-attempt?" in r.url and
                    "student=" in r.url and r.request.method == "GET", timeout=10000):
                page.locator('#examAttemptTable tr:has(td:text-is("张三")) [data-exam-action="view"]').click()
            page.wait_for_selector("#examResultModal.show")
            result_text = page.inner_text("#examResultContent")
            item_row_count = page.evaluate(
                "() => { const ts=document.querySelectorAll('#examResultContent table'); return ts.length>1 ? ts[1].querySelectorAll('tbody tr').length : 0; }")
            check("查看评分结果表弹窗内容完整（动态渲染 18 子项含 fw_enabled）",
                  "期末实操考试评分结果表" in result_text and "张三" in result_text and
                  "2025001" in result_text and "40 / 50" in result_text and
                  "网络连通" in result_text and "防火墙规则（fw）" in result_text and
                  "SSH加固" in result_text and "fw_enabled" in result_text and
                  "ufw 已启用" in result_text and "fw_only" in result_text and
                  "手动交卷" in result_text and item_row_count == 18,
                  {"item_row_count": item_row_count, "text": result_text[:400]})
            check("结果表有打印按钮",
                  "打印结果表" in page.inner_text("#examResultModal"))
            page.click("#examResultModal .modal-close")

            # 修改成绩（实时合计 + 保存）
            page.locator('#examAttemptTable tr:has(td:text-is("张三")) [data-exam-action="edit"]').click()
            page.wait_for_selector("#examScoreModal.show")
            score_row_count = page.locator("#examScoreInputs .score-row").count()
            fw_label = page.locator("#examScoreInputs .score-row").filter(has=page.locator('[data-exam-score="fw"]')).inner_text()
            old_total = page.inner_text("#examScoreTotal")
            page.fill('[data-exam-score="fw"]', "10")
            new_total = page.inner_text("#examScoreTotal")
            page.fill("#examScoreRemark", "UI复核改分 42")
            check("改分弹窗仍 6 组（fw 0–12），初始合计 40、改 fw=10 后实时合计 42",
                  score_row_count == 6 and "0–12" in fw_label and
                  old_total.strip() == "40" and new_total.strip() == "42",
                  (score_row_count, fw_label, old_total, new_total))
            with page.expect_response(
                    lambda r: r.url.endswith("/api/lab/exam-attempt/score") and
                    r.request.method == "PUT", timeout=10000) as resp_info:
                page.click("#examScoreSaveBtn")
            saved_score = resp_info.value.json()
            page.wait_for_function("() => !document.getElementById('examScoreModal').classList.contains('show')")
            page.wait_for_function(
                "() => document.getElementById('examAttemptTable').innerText.includes('42')")
            check("修改成绩保存成功：42 分 + 备注 + 列表刷新",
                  saved_score.get("ok") and (saved_score.get("data") or {}).get("score") == 42 and
                  (saved_score.get("data") or {}).get("teacherRemark") == "UI复核改分 42" and
                  "42" in page.inner_text("#examAttemptTable") and
                  "是" in page.inner_text("#examAttemptTable"), saved_score)

            # 导出按钮
            with page.expect_download(timeout=15000) as dl_info:
                page.click("#examAttemptExportBtn")
            filename = dl_info.value.suggested_filename
            check("导出期末实操成绩 CSV 按钮可用",
                  bool(re.match(r"^final-exam-practical-\d{8}\.csv$", filename)), filename)

            # 重置考试
            page.on("dialog", lambda d: d.accept())
            with page.expect_response(
                    lambda r: r.url.endswith("/api/lab/exam-attempt/reset") and
                    r.request.method == "POST", timeout=10000) as resp_info:
                page.locator('#examAttemptTable tr:has(td:text-is("张三")) [data-exam-action="reset"]').click()
            reset_res = resp_info.value.json()
            page.wait_for_function(
                "() => { const tr=[...document.querySelectorAll('#examAttemptTable tr')].find(r=>r.innerText.includes('张三')); return tr && tr.innerText.includes('未开始'); }")
            check("重置考试成功：列表张三变未开始",
                  reset_res.get("ok") and
                  "未开始" in page.inner_text("#examAttemptTable"), reset_res)

            # 一键关闭
            with page.expect_response(
                    lambda r: r.url.endswith("/api/lab/exam-access/config") and
                    r.request.method == "PUT", timeout=10000) as resp_info:
                page.click("#examCloseBtn")
            closed = resp_info.value.json()
            page.wait_for_function(
                "() => document.getElementById('examAccessStatus').innerText.includes('已关闭')")
            check("一键关闭考试：PUT open=false + 状态变为已关闭",
                  closed.get("ok") and (closed.get("data") or {}).get("open") is False and
                  "已关闭" in page.inner_text("#examAccessStatus"), closed)
            check("教师页全程无 JS 运行时错误", not page_errors, page_errors)

            # 服务端最终状态确认
            code, j = call("GET", "/api/lab/exam-access")
            check("最终公开状态为关闭", code == 200 and (j.get("data") or {}).get("open") is False, j)
            code, j = call("GET", "/api/lab/exam-attempt?step=" + STEP + "&student=" + urllib.parse.quote("张三"), token=TEACHER)
            check("重置后教师查看张三为 not_started",
                  code == 200 and (j.get("data") or {}).get("status") == "not_started", j)
            browser.close()

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
