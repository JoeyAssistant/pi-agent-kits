"""review.py — file-browser 的「文档评审」：存储 + 页面壳。

客户端逻辑在 static/review.js，样式在 static/review.css，Markdown 渲染用 static/marked.min.js（vendored, MIT）。
评论落盘到 ~/.local/state/file-browser/reviews/<文件路径>.jsonl，不进被浏览的仓；指挥官直接读 jsonl，
或通过 HTTP：GET /api/reviews?file=… · POST /api/reviews {action: add|delete|update}。状态取值：
open → applied / answered / wontfix（由处理方改，页面刷新即见）。
"""
import html
import json
import os
import time
from urllib.parse import quote

STATE_DIR = os.path.expanduser("~/.local/state/file-browser/reviews/")
TYPES = ("ask", "change", "del")
STATUSES = ("open", "applied", "answered", "wontfix")


def path_for(rel):
    safe = rel.strip("/").replace("/", "__")
    return os.path.join(STATE_DIR, safe + ".jsonl")


def load(rel):
    p = path_for(rel)
    if not os.path.exists(p):
        return []
    out = []
    with open(p, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    return out


def save(rel, items):
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = path_for(rel) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        for it in items:
            f.write(json.dumps(it, ensure_ascii=False) + "\n")
    os.replace(tmp, path_for(rel))


def _clean_anchor(a):
    if not isinstance(a, dict):
        return {}
    out = {}
    for k in ("quote", "prefix", "suffix"):
        v = a.get(k)
        if isinstance(v, str):
            out[k] = v[:4000]
    for k in ("start", "end"):
        v = a.get(k)
        if isinstance(v, int):
            out[k] = v
    return out


def add(rel, typ, text, anchor):
    items = load(rel)
    typ = typ if typ in TYPES else "ask"
    items.append({
        "id": int(time.time() * 1000),
        "file": rel,
        "type": typ,
        "text": str(text or "").strip()[:4000],
        "anchor": _clean_anchor(anchor),
        "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
        "status": "open",
    })
    save(rel, items)
    return items


def delete(rel, cid):
    items = [it for it in load(rel) if str(it.get("id")) != str(cid)]
    save(rel, items)
    return items


def update(rel, cid, status):
    items = load(rel)
    for it in items:
        if str(it.get("id")) == str(cid) and status in STATUSES:
            it["status"] = status
    save(rel, items)
    return items


def page(rel, markdown, size_s, root_label):
    """评审页：正文由 marked 在浏览器里渲染；Markdown 原文内嵌在 text/plain script 里，省一次请求。"""
    src = html.escape(markdown).replace("</script>", "<\\/script>")
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{html.escape(os.path.basename(rel))} · file-browser</title>
<link rel="stylesheet" href="/__static/review.css">
</head><body>
<div class="bar"><span>{html.escape(root_label)}</span><span>/</span><span class="name">{html.escape(rel)}</span>
<span>{size_s}</span><span class="sp"></span>
<span class="hint">拖选正文或点段落右侧 + 添加评论</span><a href="/{quote(rel)}?raw=1" target="_blank">查看原文</a></div>
<div class="layout">
  <nav class="rail" id="rail">
    <details class="toc" id="toc" open><summary>目录 <span class="n" id="toc-n"></span></summary><nav class="toc-list" id="toc-list"></nav></details>
  </nav>
  <main class="doc" id="doc"><div class="doc-inner" id="doc-inner"></div></main>
  <aside class="side" id="side">
    <div class="side-head" id="side-head">
      <div class="side-title">评论 <span class="n">待处理 <b id="n-open">0</b> · 全部 <b id="n-all">0</b></span></div>
      <div class="tabs"><span class="tab on" data-f="open">待处理</span><span class="tab" data-f="done">已处理</span><span class="tab" data-f="all">全部</span></div>
    </div>
    <div class="side-list" id="list"></div>
  </aside>
</div>
<div id="selbtn">评论</div>
<script type="text/plain" id="md">{src}</script>
<script src="/__static/marked.min.js"></script>
<script src="/__static/review.js"></script>
</body></html>"""
