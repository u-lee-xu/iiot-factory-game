# -*- coding: utf-8 -*-
"""静态资源缓存策略回归测试（自包含临时服务）。

覆盖：
  - HTML: no-cache + ETag/Last-Modified，条件请求 304；
  - VitePress 哈希 assets: immutable + ETag；assets/redraw 不 immutable；
  - 根 JS/CSS/JSON 带 ?v= 长缓存、无 ?v= no-cache + ETag；labs/all.json 实测同样规则；
  - 图片/视频/PDF 等 public, max-age=86400；
  - /textbook/admin 动态 HTML no-cache；/api 保持 no-store；
  - NODE_ENV=development 保持 no-store。

用法：
  python3 tests/static_cache_headers.py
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
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASE = ""
passed, failed = [], []


def check(name, ok, detail=""):
    if ok:
        passed.append(name)
        print("PASS  " + name)
    else:
        failed.append(name)
        print("FAIL  " + name + ((" → " + str(detail)) if detail else ""))


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def prepare_temp_app():
    tmp = Path(tempfile.mkdtemp(prefix="static-cache-test-"))
    for f in ROOT.glob("*.js"):
        shutil.copy2(f, tmp / f.name)
    shutil.copy2(ROOT / "package.json", tmp / "package.json")
    shutil.copytree(ROOT / "routes", tmp / "routes")
    os.symlink(ROOT / "node_modules", tmp / "node_modules")
    (tmp / "data").mkdir()
    if (ROOT / "data" / "game-content.json").exists():
        shutil.copy2(ROOT / "data" / "game-content.json", tmp / "data" / "game-content.json")
    public = tmp / "public"
    (public / "textbook" / "assets" / "redraw").mkdir(parents=True)
    (public / "textbook" / "ch0").mkdir(parents=True)
    (public / "textbook" / "labs").mkdir(parents=True)
    (public / "css").mkdir(parents=True)
    (public / "textbook" / "assets" / "app.tFgZL_U9.js").write_bytes(b"console.log('app');\n" * 200)
    (public / "textbook" / "assets" / "ch0_index.md.Dyj_F65H.lean.js").write_text("export default 1;\n")
    (public / "textbook" / "assets" / "redraw" / "iec-test.svg").write_text("<svg></svg>\n")
    (public / "textbook" / "ch0" / "index.html").write_text("<!doctype html><html><body>ch0</body></html>\n")
    (public / "textbook" / "lab-ch2.js").write_bytes(b"// lab\n" * 300)
    (public / "textbook" / "views.js").write_text("/* views */\n")
    (public / "textbook" / "mermaid.min.js").write_text("/* mermaid */\n")
    (public / "textbook" / "labs" / "all.json").write_text('{"version":1,"steps":[]}\n')
    (public / "textbook" / "logo.svg").write_text("<svg>logo</svg>\n")
    (public / "css" / "app.css").write_text("body{}\n")
    (public / "teacher.html").write_text("<!doctype html><html><body>admin</body></html>\n")
    (public / "teacher-login.html").write_text("<!doctype html><html><body>login</body></html>\n")
    return tmp


def start_server(tmp, node_env="production"):
    port = free_port()
    env = os.environ.copy()
    env["PORT"] = str(port)
    env["NODE_ENV"] = node_env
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
            urllib.request.urlopen(base + "/api/lab/exam-access", timeout=1)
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


def fetch(path, headers=None):
    req = urllib.request.Request(BASE + path, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
    except urllib.error.HTTPError as e:
        body = e.read()
        return e.code, {k.lower(): v for k, v in e.headers.items()}, body


def main():
    global BASE
    tmp = prepare_temp_app()
    proc = log_f = None
    try:
        proc, BASE, log_f, log_path = start_server(tmp, "production")

        # 1. 哈希 assets
        status, h, body = fetch("/textbook/assets/app.tFgZL_U9.js")
        asset_size = len(body)
        etag = h.get("etag", "")
        check("哈希 assets 200 + immutable + ETag/Last-Modified",
              status == 200 and h.get("cache-control") == "public, max-age=31536000, immutable" and
              bool(etag) and bool(h.get("last-modified")), h)
        status2, h2, body2 = fetch("/textbook/assets/app.tFgZL_U9.js", {"If-None-Match": etag})
        check("哈希 assets If-None-Match → 304 且 body 为 0",
              status2 == 304 and len(body2) == 0, (status2, len(body2)))
        print("  body size: 200=%d bytes → 304=%d bytes" % (asset_size, len(body2)))
        status, h, _ = fetch("/textbook/assets/ch0_index.md.Dyj_F65H.lean.js")
        check(".lean.js 哈希资源 immutable",
              status == 200 and h.get("cache-control") == "public, max-age=31536000, immutable", h)
        status, h, _ = fetch("/textbook/assets/redraw/iec-test.svg")
        check("assets/redraw 不 immutable（max-age=86400）",
              status == 200 and "immutable" not in h.get("cache-control", "") and
              h.get("cache-control") == "public, max-age=86400" and bool(h.get("etag")), h)

        # 2. HTML no-cache + 304
        status, h, body = fetch("/textbook/ch0/")
        html_size = len(body)
        etag = h.get("etag", "")
        check("HTML 200 + no-cache + ETag",
              status == 200 and h.get("cache-control") == "no-cache" and bool(etag) and
              bool(h.get("last-modified")), h)
        status2, _, body2 = fetch("/textbook/ch0/", {"If-None-Match": etag})
        check("HTML If-None-Match → 304 且 body 为 0",
              status2 == 304 and len(body2) == 0, (status2, len(body2)))
        print("  body size: html 200=%d bytes → 304=%d bytes" % (html_size, len(body2)))

        # 3. ?v= 根资源长缓存；无版本 no-cache
        for path, label in [
            ("/textbook/lab-ch2.js?v=265", "lab-ch2.js?v=265"),
            ("/textbook/labs/all.json?v=110", "labs/all.json?v=110"),
            ("/textbook/views.js?v=2", "views.js?v=2"),
            ("/css/app.css?v=3", "css/app.css?v=3"),
        ]:
            status, h, _ = fetch(path)
            etag = h.get("etag", "")
            check("%s → immutable + ETag" % label,
                  status == 200 and h.get("cache-control") == "public, max-age=31536000, immutable" and
                  bool(etag), h)
            status2, _, body2 = fetch(path, {"If-None-Match": etag})
            check("%s 条件请求 → 304" % label, status2 == 304 and len(body2) == 0, status2)
        for path, label in [
            ("/textbook/views.js", "views.js"),
            ("/textbook/mermaid.min.js", "mermaid.min.js"),
            ("/textbook/lab-ch2.js", "lab-ch2.js 无版本"),
            ("/textbook/labs/all.json", "labs/all.json 无版本"),
            ("/css/app.css", "css/app.css 无版本"),
        ]:
            status, h, _ = fetch(path)
            etag = h.get("etag", "")
            check("%s → no-cache + ETag 且可 304" % label,
                  status == 200 and h.get("cache-control") == "no-cache" and bool(etag), h)
            status2, _, body2 = fetch(path, {"If-None-Match": etag})
            check("%s 条件请求 → 304" % label, status2 == 304 and len(body2) == 0, status2)

        # 4. 图片等其它静态资源
        status, h, _ = fetch("/textbook/logo.svg")
        check("图片/SVG → public,max-age=86400 + ETag",
              status == 200 and h.get("cache-control") == "public, max-age=86400" and bool(h.get("etag")), h)

        # 5. 动态 HTML no-cache / API no-store
        status, h, _ = fetch("/textbook/admin")
        check("/textbook/admin 200 + no-cache（不 no-store）",
              status == 200 and h.get("cache-control") == "no-cache", h)
        status, h, _ = fetch("/api/lab/exam-access")
        check("/api/lab/exam-access 保持 Cache-Control no-store",
              status == 200 and h.get("cache-control") == "no-store", h)

        # 6. 开发环境继续 no-store
        stop_server(proc, log_f)
        proc = log_f = None
        proc, BASE, log_f, log_path = start_server(tmp, "development")
        status, h, _ = fetch("/textbook/assets/app.tFgZL_U9.js")
        check("NODE_ENV=development 静态资源保持 no-store",
              status == 200 and "no-store" in h.get("cache-control", ""), h)

        print("\n结果：%d passed, %d failed" % (len(passed), len(failed)))
        return 1 if failed else 0
    finally:
        stop_server(proc, log_f)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
