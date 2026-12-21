# -*- coding: utf-8 -*-
"""期末实操成绩导出 API 回归测试（A/B 两套）。

前置：
  - 平台服务运行在 SERVER（默认 http://127.0.0.1:3000），且 labs/all.json 含
    final-exam-lab 与 final-exam-lab-b（category=exam, taskGroups 4 组, 权重合计 50）
  - 环境变量 TEACHER_TOKEN：教师 token（测试创建/删除学生 + 导出）
  - 测试用临时/测试库，不依赖生产库
用法：
  SERVER=http://127.0.0.1:3100 TEACHER_TOKEN=xxx python3 tests/lab_exam_export_api.py
"""
import csv
import io
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = os.environ.get("SERVER", "http://127.0.0.1:3000").rstrip("/")
TEACHER = os.environ.get("TEACHER_TOKEN", "").strip()
STAMP = str(int(time.time() * 1000))
FIXTURE = os.path.join(os.path.dirname(__file__), "fixtures", "final-exam-all.json")
STEP_A = "final-exam-lab"
STEP_B = "final-exam-lab-b"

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
    text = raw.decode("utf-8-sig")
    return list(csv.reader(io.StringIO(text)))


def login(name):
    return call("POST", "/api/login", {"name": name, "password": "123456"})


def group_weight_map(exam):
    wmap = {c["id"]: int(c.get("weight", 0)) for c in exam["checks"]}
    return [(g["label"], sum(wmap.get(cid, 0) for cid in g["checks"])) for g in exam["taskGroups"]]


def main():
    if not TEACHER:
        print("需要 TEACHER_TOKEN 环境变量", file=sys.stderr)
        return 2
    with open(FIXTURE, "r", encoding="utf-8") as f:
        fixture = json.load(f)
    exams = [s for s in fixture["steps"] if s.get("id") in (STEP_A, STEP_B)]
    by_step = {s["id"]: s for s in exams}
    if set(by_step.keys()) != {STEP_A, STEP_B}:
        print("fixture 缺少 A/B 考试步骤", file=sys.stderr)
        return 2
    exam_a = by_step[STEP_A]

    name_a = "考试甲_" + STAMP
    name_b = "考试乙_" + STAMP
    name_c = "考试丙_" + STAMP
    sid_a = "99" + STAMP[-8:] + "1"
    sid_b = "99" + STAMP[-8:] + "2"
    class_a = "考试班A_" + STAMP
    class_b = "考试班B_" + STAMP

    code, j = call("POST", "/api/teacher/students", {"students": [
        {"name": name_a, "studentId": sid_a, "className": class_a},
        {"name": name_b, "studentId": sid_b, "className": class_b},
        {"name": name_c, "studentId": "", "className": ""},
    ]}, TEACHER)
    if not (code == 200 and j.get("ok")):
        print("创建测试学生失败:", code, j, file=sys.stderr)
        return 2
    try:
        code, j = login(name_a)
        token_a = j.get("token")
        code_c, jc = login(name_c)
        token_c = jc.get("token")
        if not token_a or not token_c:
            print("登录测试学生失败", j, jc, file=sys.stderr)
            return 2
        now = int(time.time() * 1000)
        all_items = {s["id"]: [{"id": c["id"], "ok": True} for c in s["checks"]] for s in exams}
        code, j = call("PUT", "/api/lab/progress", {
            "lab": "all",
            "done": {STEP_A: 1, STEP_B: 1, "other-assess": 1},
            "doneAt": {STEP_A: now, STEP_B: now + 1, "other-assess": now + 2},
            "total": 3,
            "startedAt": now - 3600000,
            "meta": {
                "scores": {STEP_A: 50, STEP_B: 50, "other-assess": 90},
                "assessItems": {
                    STEP_A: {"at": now, "score": 50, "items": all_items[STEP_A]},
                    STEP_B: {"at": now + 1, "score": 50, "items": all_items[STEP_B]},
                },
                "assessMs": {STEP_A: 3600000, STEP_B: 3600000},
            }
        }, token_a)
        if code != 200:
            print("提交甲进度失败", code, j, file=sys.stderr)
            return 2
        code, j = call("PUT", "/api/lab/progress", {
            "lab": "all",
            "done": {STEP_A: 1},
            "doneAt": {STEP_A: now + 3},
            "total": 3,
            "startedAt": now,
            "meta": {"scores": {STEP_A: 80}}   # 超过 50，应夹紧；无 items
        }, token_c)
        if code != 200:
            print("提交丙进度失败", code, j, file=sys.stderr)
            return 2

        # 权限 / 校验（通用）
        code, j = call("GET", "/api/lab/exam-export.csv?step=" + STEP_A)
        check("匿名 → 401", code == 401, (code, j))
        code, j = call("GET", "/api/lab/exam-export-checks.csv?step=" + STEP_A)
        check("明细匿名 → 401", code == 401, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=" + STEP_A, token=token_a)
        check("学生 → 403", code == 403, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv", token=TEACHER)
        check("缺少 step → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=bad!", token=TEACHER)
        check("非法 step → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=no-such-step", token=TEACHER)
        check("不存在 step → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=other-assess", token=TEACHER)
        check("非考试步骤 → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=" + STEP_A + "&lab=plc", token=TEACHER)
        check("lab=plc → 400", code == 400, (code, j))
        code, j = call("GET", "/api/lab/exam-export.csv?step=" + STEP_A + "&scope=bad", token=TEACHER)
        check("非法 scope → 400", code == 400, (code, j))

        for exam in exams:
            step = exam["id"]
            check_count = len(exam["checks"])
            gw = group_weight_map(exam)
            expected_tasks = [f"{label}得分（{w}）" for label, w in gw]
            qstep = urllib.parse.quote(step)

            # 主表
            status, headers, raw = raw_get("/api/lab/exam-export.csv?step=" + qstep, token=TEACHER)
            check(f"[{step}] 主表教师 200", status == 200, status)
            check(f"[{step}] 主表 BOM/CRLF", raw.startswith(b"\xef\xbb\xbf") and b"\r\n" in raw, raw[:8])
            check(f"[{step}] 主表 Content-Type/Cache",
                  "text/csv" in headers.get("Content-Type", "") and
                  "no-store" in headers.get("Cache-Control", ""), headers)
            cd = headers.get("Content-Disposition", "")
            check(f"[{step}] 主表文件名",
                  re.search(r'filename="final-exam-' + re.escape(step) + r'-\d{8}\.csv"', cd), cd)
            rows = csv_rows(raw)
            expected_head = ["姓名", "学号", "班级", "是否提交", "总分（满分50）"] + expected_tasks + [
                "提交时间", "最近更新", "用时（分钟）"]
            check(f"[{step}] 主表表头/动态任务列", rows and rows[0] == expected_head, rows[0] if rows else None)
            by_name = {r[0]: r for r in rows[1:]}
            check(f"[{step}] 主表 scope=all 含 3 人", len(by_name) == 3, list(by_name.keys()))
            a = by_name.get(name_a) or []
            b = by_name.get(name_b) or []
            c = by_name.get(name_c) or []
            check(f"[{step}] 甲：提交/总分/四任务/用时",
                  len(a) == 12 and a[3] == "是" and a[4] == "50" and a[5:9] == [str(w) for _, w in gw] and
                  bool(re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$", a[9])) and a[10] != "" and a[11] == "60.0", a)
            check(f"[{step}] 乙：未提交留空", len(b) == 12 and b[3] == "否" and b[4:12] == [""] * 8, b)
            if step == STEP_A:
                check(f"[{step}] 丙：仅分数提交、夹紧 50、任务分留空",
                      len(c) == 12 and c[3] == "是" and c[4] == "50" and c[5:9] == [""] * 4 and c[9] != "" and c[11] == "", c)
            else:
                check(f"[{step}] 丙未提交 B 卷 → 成绩/任务/提交/用时留空",
                      len(c) == 12 and c[3] == "否" and c[4:9] == [""] * 5 and c[9] == "" and c[11] == "", c)

            status, _, raw_a = raw_get("/api/lab/exam-export.csv?step=" + qstep + "&class=" + urllib.parse.quote(class_a), token=TEACHER)
            ra = csv_rows(raw_a)
            check(f"[{step}] class 精确过滤", status == 200 and len(ra) == 2 and ra[1][0] == name_a, ra)
            status, _, raw_c = raw_get("/api/lab/exam-export.csv?step=" + qstep + "&class=" + urllib.parse.quote("未分班"), token=TEACHER)
            rc = csv_rows(raw_c)
            check(f"[{step}] class=未分班", status == 200 and len(rc) == 2 and rc[1][0] == name_c, rc)
            status, _, raw_sub = raw_get("/api/lab/exam-export.csv?step=" + qstep + "&scope=submitted", token=TEACHER)
            rs = csv_rows(raw_sub)
            names_sub = [r[0] for r in rs[1:]]
            expected_names = {name_a, name_c} if step == STEP_A else {name_a}
            check(f"[{step}] scope=submitted 仅已提交", status == 200 and set(names_sub) == expected_names, names_sub)

            # 分项明细
            status, headers2, raw2 = raw_get("/api/lab/exam-export-checks.csv?step=" + qstep, token=TEACHER)
            check(f"[{step}] 明细教师 200", status == 200, status)
            check(f"[{step}] 明细 BOM/CRLF", raw2.startswith(b"\xef\xbb\xbf") and b"\r\n" in raw2, raw2[:8])
            cd2 = headers2.get("Content-Disposition", "")
            check(f"[{step}] 明细文件名",
                  re.search(r'filename="final-exam-' + re.escape(step) + r'-checks-\d{8}\.csv"', cd2), cd2)
            rows2 = csv_rows(raw2)
            head2 = ["姓名", "学号", "班级", "任务分组", "评分点ID", "评分点", "分值", "是否达成", "得分", "提交时间", "总分（满分50）"]
            check(f"[{step}] 明细表头", rows2 and rows2[0] == head2, rows2[0] if rows2 else None)
            a_rows = [r for r in rows2[1:] if r and r[0] == name_a]
            b_rows = [r for r in rows2[1:] if r and r[0] == name_b]
            c_rows = [r for r in rows2[1:] if r and r[0] == name_c]
            expected_c = check_count if step == STEP_A else 0
            check(f"[{step}] 明细默认 submitted：甲/丙/乙行数",
                  len(a_rows) == check_count and len(c_rows) == expected_c and len(b_rows) == 0,
                  (len(a_rows), len(c_rows), len(b_rows)))
            check(f"[{step}] 明细甲 {check_count} 行达成/分值/得分/总分",
                  len(a_rows) == check_count and
                  all(r[7] == "是" and r[8] == r[6] and r[10] == "50" for r in a_rows) and
                  sum(int(r[8]) for r in a_rows) == 50 and
                  {r[4] for r in a_rows} == {c["id"] for c in exam["checks"]} and
                  {r[3] for r in a_rows} == {g["label"] for g in exam["taskGroups"]}, a_rows[:2])
            if step == STEP_A:
                formula = next((r for r in a_rows if r[4] == "win_ping"), None)
                check(f"[{step}] 明细公式注入转义",
                      formula and formula[5] == "'=公式检查" and formula[6] == "2" and formula[8] == "2", formula)
                check(f"[{step}] 明细丙无分项记录留空",
                      all(r[7] == "" and r[8] == "" for r in c_rows) and all(r[10] == "50" for r in c_rows), c_rows[:1])
            status, _, raw2all = raw_get("/api/lab/exam-export-checks.csv?step=" + qstep + "&scope=all", token=TEACHER)
            rows2all = csv_rows(raw2all)
            b_all = [r for r in rows2all[1:] if r and r[0] == name_b]
            c_all = [r for r in rows2all[1:] if r and r[0] == name_c]
            check(f"[{step}] 明细 scope=all 含乙/丙 {check_count} 行",
                  status == 200 and len(b_all) == check_count and len(c_all) == check_count,
                  (len(b_all), len(c_all)))

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        for n in (name_a, name_b, name_c):
            call("DELETE", "/api/teacher/student/" + urllib.parse.quote(n), token=TEACHER)


if __name__ == "__main__":
    sys.exit(main())
