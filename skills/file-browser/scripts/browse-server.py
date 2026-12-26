#!/usr/bin/env python3
"""局域网文件浏览服务器：浏览器内直接查看文件内容（纯标准库，零依赖）。

用法: python3 browse-server.py <共享根目录> [端口]
- 目录 → HTML 列表（可导航）
- 文本/代码 → 页面内 <pre> 渲染（UTF-8）
- Markdown → 简单渲染（标题/代码块/链接），可切回原文
- 图片 → 内联预览；二进制 → 提供下载
- 仅监听局域网，路径锁定在根目录内，隐藏文件展示（仅滤 .DS_Store 噪音）
"""
import html
import json
import mimetypes
import os
import socketserver
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse, quote, parse_qs

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import review  # noqa: E402  行内评论（scripts/review.py）

ROOT = os.path.realpath(sys.argv[1] if len(sys.argv) > 1 else ".")
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8000

TEXT_EXTS = {".py", ".sh", ".md", ".txt", ".json", ".yaml", ".yml", ".toml", ".ts", ".js",
             ".css", ".csv", ".ini", ".cfg", ".conf", ".log", ".xml", ".sql", ".rs", ".go",
             ".c", ".h", ".cpp", ".java", ".rb", ".php", ".html", ".htm", ".svg", ".env"}
IMG_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico"}
MAX_INLINE = 2 * 1024 * 1024  # 超过 2MB 的文本不内联

PAGE = """<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8">
<title>{title}</title><style>
body{{font:14px/1.6 ui-monospace,Menlo,monospace;margin:24px auto;max-width:960px;padding:0 16px;color:#1a1a1a}}
a{{color:#0366d6;text-decoration:none}} a:hover{{text-decoration:underline}}
table{{border-collapse:collapse;width:100%}} td,th{{padding:6px 10px;border-bottom:1px solid #eee;text-align:left}}
td.sz{{color:#888;white-space:nowrap}} th{{color:#555;border-bottom:2px solid #ddd}}
pre{{background:#f6f8fa;padding:14px;border-radius:6px;overflow:auto;white-space:pre-wrap;word-break:break-word}}
h1{{font-size:18px}} .crumb{{color:#888}} img{{max-width:100%;border:1px solid #ddd}}
.bar{{margin:8px 0;color:#666}}</style></head><body>
<div class="crumb">{crumb}</div><h1>{title}</h1>{body}
<hr><span class="crumb">browse-server · {root}</span></body></html>"""


def crumb(rel):
    parts, out, cur = [p for p in rel.split("/") if p], [], ""
    links = ['<a href="/">🏠 根目录</a>']
    for p in parts:
        cur = f"{cur}/{p}"
        links.append(f'<a href="{quote(cur)}/">{html.escape(p)}</a>')
    return " / ".join(links)


def page(rel, title, body):
    return PAGE.format(title=html.escape(title), crumb=crumb(rel),
                       title_h=html.escape(title), body=body,
                       root=html.escape(ROOT)).replace("{title_h}", html.escape(title))


STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
STATIC_OK = {"marked.min.js": "text/javascript; charset=utf-8", "review.js": "text/javascript; charset=utf-8", "review.css": "text/css; charset=utf-8"}


def listing(rel_dir):
    full = os.path.join(ROOT, rel_dir.lstrip("/"))
    try:
        entries = sorted(os.scandir(full), key=lambda e: (not e.is_dir(), e.name.lower()))
    except PermissionError:
        return page(rel_dir, "403", "<p>无权限</p>")
    rows = []
    if rel_dir.strip("/"):
        parent = os.path.dirname(rel_dir.strip("/"))
        parent_url = f"/{quote(parent)}/" if parent else "/"
        rows.append(f'<tr><td><a href="{parent_url}">📁 ..</a></td><td class="sz"></td><td></td></tr>')
    for e in entries:
        if e.name == ".DS_Store":
            continue
        rel = "/" + f"{rel_dir.strip('/')}/{e.name}".strip("/")
        if e.is_dir():
            rows.append(f'<tr><td><a href="{quote(rel)}/">📁 {html.escape(e.name)}/</a></td>'
                        f'<td class="sz">-</td><td class="sz">{time.strftime("%Y-%m-%d %H:%M", time.localtime(e.stat().st_mtime))}</td></tr>')
        else:
            sz = e.stat().st_size
            szs = f"{sz/1024:.1f}K" if sz < 1e6 else f"{sz/1e6:.1f}M"
            rows.append(f'<tr><td><a href="{quote(rel)}">📄 {html.escape(e.name)}</a></td>'
                        f'<td class="sz">{szs}</td><td class="sz">{time.strftime("%Y-%m-%d %H:%M", time.localtime(e.stat().st_mtime))}</td></tr>')
    body = '<table><tr><th>名称</th><th>大小</th><th>修改时间</th></tr>' + "".join(rows) + "</table>"
    return page(rel_dir or "/", rel_dir or "根目录", body)


def view_file(rel):
    full = os.path.join(ROOT, rel.lstrip("/"))
    ext = os.path.splitext(full)[1].lower()
    size = os.path.getsize(full)
    if ext in IMG_EXTS:
        body = f'<img src="/{quote(rel)}" alt="{html.escape(rel)}">'
        return page(rel, os.path.basename(rel), body)
    if ext in TEXT_EXTS or size < 64 * 1024:
        try:
            with open(full, encoding="utf-8", errors="replace") as f:
                text = f.read(MAX_INLINE)
        except OSError as e:
            return page(rel, "error", f"<p>{html.escape(str(e))}</p>")
        size_s = f"{size/1024:.1f}K" if size < 1e6 else f"{size/1e6:.1f}M"
        if ext == ".md":
            return review.page("/" + rel, text, size_s, ROOT)
        body = (f'<div class="bar">{size_s} · {ext or "text"}</div>'
                + f"<pre>{html.escape(text)}{'…（已截断）' if size > MAX_INLINE else ''}</pre>")
        return page(rel, os.path.basename(rel), body)
    # 二进制：给下载链接
    body = f'<p>{html.escape(rel)}（二进制，{size/1024:.1f}K）</p><p><a href="/{quote(rel)}?raw=1">⬇ 下载</a></p>'
    return page(rel, os.path.basename(rel), body)


class Handler(BaseHTTPRequestHandler):
    def _send(self, content, ctype="text/html; charset=utf-8", code=200):
        # 先编码再量长度：Content-Length 必须是字节数，中文按字符数算会截断响应
        body = content if isinstance(content, bytes) else content.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = unquote(urlparse(self.path).path)
        qs = parse_qs(urlparse(self.path).query or "")
        if path.startswith("/__static/"):
            name = path[len("/__static/"):]
            if name not in STATIC_OK:
                return self._send("404 Not Found", code=404)
            with open(os.path.join(STATIC_DIR, name), "rb") as f:
                return self._send(f.read(), STATIC_OK[name])
        if path == "/api/reviews":
            rel = (qs.get("file", [""])[0] or "/").lstrip("/")
            full = os.path.realpath(os.path.join(ROOT, rel))
            if full != ROOT and not full.startswith(ROOT + os.sep):
                return self._send("[]", "application/json")
            return self._send(json.dumps(review.load("/" + rel), ensure_ascii=False), "application/json; charset=utf-8")
        raw = "raw=1" in (urlparse(self.path).query or "")
        rel = path.lstrip("/")
        full = os.path.realpath(os.path.join(ROOT, rel))
        if full != ROOT and not full.startswith(ROOT + os.sep):
            return self._send("403 Forbidden", code=403)
        if os.path.isdir(full):
            return self._send(listing("/" + rel))
        if not os.path.exists(full):
            return self._send("404 Not Found", code=404)
        if raw:
            ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
            with open(full, "rb") as f:
                return self._send(f.read(), ctype)
        return self._send(view_file("/" + rel))

    def do_POST(self):
        if urlparse(self.path).path != "/api/reviews":
            return self._send("404 Not Found", code=404)
        try:
            n = int(self.headers.get("Content-Length") or 0)
            req = json.loads(self.rfile.read(n) or b"{}")
            rel = "/" + (req.get("file") or "/").lstrip("/")
            full = os.path.realpath(os.path.join(ROOT, rel.lstrip("/")))
            if full != ROOT and not full.startswith(ROOT + os.sep):
                return self._send('{"ok":false,"error":"forbidden"}', "application/json", 403)
            action = req.get("action")
            if action == "add":
                if req.get("type") != "del" and not str(req.get("text") or "").strip():
                    return self._send('{"ok":false,"error":"empty"}', "application/json")
                items = review.add(rel, req.get("type"), req.get("text"), req.get("anchor"))
            elif action == "delete":
                items = review.delete(rel, req.get("id"))
            elif action == "update":
                items = review.update(rel, req.get("id"), req.get("status"))
            else:
                return self._send('{"ok":false,"error":"bad action"}', "application/json")
            return self._send(json.dumps({"ok": True, "count": len(items)}, ensure_ascii=False), "application/json")
        except (ValueError, OSError) as e:
            return self._send(json.dumps({"ok": False, "error": str(e)}), "application/json", 400)

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))


if __name__ == "__main__":
    socketserver.TCPServer.allow_reuse_address = True
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"browse-server: {ROOT} → http://0.0.0.0:{PORT}")
    srv.serve_forever()
