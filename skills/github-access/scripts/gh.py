#!/usr/bin/env python3
"""GitHub API 速查：搜仓库、搜代码、看概况、列目录树、读文件、搜文件、取 README 章节。

- 零第三方依赖，只用 Python 标准库；走 api.github.com（各域名独立，页面被墙时它常通）。
- token 读取顺序：先环境变量 GITHUB_TOKEN，再 ~/.config/gh/hosts.yml 里的 oauth_token；都没有则匿名（60 次/小时，搜代码不可用）。永不打印 token。
- <repo> 写 owner/repo 或 GitHub URL 均可；行宽超限自动截断，长输出有上限并提示收紧范围。
- 退出码：0 成功；1 API 报错或参数错误（原因在 stderr）。

用法：
  gh.py search <关键词>...                   搜仓库，按 star 排序，前 10
  gh.py code <查询>...                       搜代码（需 token），如 code "triggerTurn" repo:owner/name
  gh.py info <repo>...                       概况：star/fork/语言/协议/日期/描述/顶层目录/SKILL.md
  gh.py tree <repo> [正则]                   文件路径，可按正则筛（忽略大小写）
  gh.py read <repo> <path> [n=60]            文件前 n 个非空行（最多 400）
  gh.py lines <repo> <path> <a> <b>          文件第 a-b 行（最多 400 行）
  gh.py grep <repo> <path> <正则> [上下文=2]  文件内正则搜索（最多 60 处）
  gh.py sec <repo> <关键词>...               README 中标题含关键词的章节
"""
import base64
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.github.com"
TIMEOUT = 25
MAX_LINES = 400


def _token():
    tok = os.environ.get("GITHUB_TOKEN")
    if tok:
        return tok.strip()
    try:
        with open(os.path.expanduser("~/.config/gh/hosts.yml"), encoding="utf-8") as f:
            m = re.search(r"^\s*oauth_token:\s*(\S+)", f.read(), re.M)
            return m.group(1) if m else None
    except OSError:
        return None


def api(path, raw=False):
    """GET API 路径；raw=True 返回文件原文。失败时打印原因并退出。"""
    headers = {
        "Accept": "application/vnd.github.raw+json" if raw else "application/vnd.github+json",
        "User-Agent": "pi-github-access",
    }
    tok = _token()
    if tok:
        headers["Authorization"] = "Bearer " + tok
    try:
        with urllib.request.urlopen(urllib.request.Request(API + path, headers=headers), timeout=TIMEOUT) as r:
            body = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        msg = e.read().decode("utf-8", "replace")
        try:
            msg = json.loads(msg).get("message", msg)
        except ValueError:
            pass
        sys.exit("GitHub API %s: %s" % (e.code, msg[:200]))
    except urllib.error.URLError as e:
        sys.exit("GitHub API 不可达: %s" % e.reason)
    return body if raw else json.loads(body)


def repo_arg(s):
    s = re.sub(r"^https?://(www\.)?github\.com/", "", s.strip().rstrip("/"))
    return re.sub(r"\.git$", "", s)


def blob_paths(repo):
    """返回 (全部文件路径, GitHub 是否因仓库过大截断了树)。"""
    t = api("/repos/%s/git/trees/HEAD?recursive=1" % repo)
    paths = [x["path"] for x in t.get("tree", []) if x["type"] == "blob"]
    return paths, t.get("truncated", False)


def fetch_file(repo, path):
    body = api("/repos/%s/contents/%s" % (repo, urllib.parse.quote(path)), raw=True)
    if body.lstrip().startswith(("[", "{")):  # 目录或 >1MB 的文件：API 回 JSON 而非原文
        try:
            d = json.loads(body)
        except ValueError:
            return body
        if isinstance(d, list) and (not d or all(isinstance(x, dict) and x.get("type") in ("file", "dir", "symlink", "submodule") for x in d)):
            sys.exit("%s 是目录：%s" % (path, "  ".join(x["name"] + ("/" if x["type"] == "dir" else "") for x in d[:300])))
        if isinstance(d, dict) and d.get("encoding") == "base64" and d.get("content"):
            return base64.b64decode(d["content"]).decode("utf-8", "replace")
    return body


def out(line, width=170):
    print(line if len(line) <= width else line[:width] + " …")


def more(n, cap, hint):
    if n > cap:
        print("   … 还有 %d 行未显示，%s" % (n - cap, hint))


# ---------- 子命令 ----------

def cmd_search(args):
    if not args:
        sys.exit("用法: search <关键词>...")
    q = " ".join(args)
    d = api("/search/repositories?" + urllib.parse.urlencode({"q": q, "sort": "stars", "per_page": 10}))
    if "items" not in d:
        sys.exit("搜索失败: %s" % d.get("message", "?"))
    print("=== %s · total %d" % (q, d["total_count"]))
    for r in d["items"]:
        out("%6d  %-40s %s  %s" % (r["stargazers_count"], r["full_name"], r["pushed_at"][:10], (r.get("description") or "")[:110]))


def cmd_code(args):
    if not args:
        sys.exit('用法: code <查询>...   # 如 code "triggerTurn" repo:owner/name')
    q = " ".join(args)
    d = api("/search/code?" + urllib.parse.urlencode({"q": q, "per_page": 20}))
    if "items" not in d:
        sys.exit("搜索失败: %s" % d.get("message", "?"))
    print("=== code: %s · total %d" % (q, d["total_count"]))
    for it in d["items"]:
        out("  %s/%s" % (it["repository"]["full_name"], it["path"]))
    more(d["total_count"], 20, "加 repo:/language: 等限定")


def cmd_info(args):
    if not args:
        sys.exit("用法: info <repo>...")
    for repo in map(repo_arg, args):
        r = api("/repos/%s" % repo)
        lic = (r.get("license") or {}).get("spdx_id")
        print("=== %s · ★%d · forks %d · %s · %s · created %s · pushed %s" % (
            r["full_name"], r["stargazers_count"], r["forks_count"], r.get("language"), lic, r["created_at"][:10], r["pushed_at"][:10]))
        out("   " + (r.get("description") or "")[:220], 240)
        paths, trunc = blob_paths(repo)
        top = sorted({p.split("/")[0] for p in paths})
        print("   files %d%s · 顶层: %s" % (len(paths), "（树被 GitHub 截断）" if trunc else "", top[:30]))
        print("   SKILL.md: %s" % [p for p in paths if p.endswith("SKILL.md")][:5])


def cmd_tree(args):
    if not args:
        sys.exit("用法: tree <repo> [正则]")
    repo = repo_arg(args[0])
    pat = re.compile(args[1], re.I) if len(args) > 1 else None
    paths, trunc = blob_paths(repo)
    hits = [p for p in paths if not pat or pat.search(p)]
    print("=== %s · %d / %d 个文件%s" % (repo, len(hits), len(paths), "（树被 GitHub 截断）" if trunc else ""))
    for p in hits[:500]:
        print("  ", p)
    more(len(hits), 500, "用正则缩小范围")


def cmd_read(args):
    if len(args) < 2:
        sys.exit("用法: read <repo> <path> [n=60]")
    repo, path = repo_arg(args[0]), args[1]
    n = min(int(args[2]) if len(args) > 2 else 60, MAX_LINES)
    lines = fetch_file(repo, path).splitlines()
    print("=== %s/%s · 共 %d 行，前 %d 个非空行" % (repo, path, len(lines), n))
    k = 0
    for i, l in enumerate(lines):
        if l.strip():
            out("%4d| %s" % (i + 1, l), 160)
            k += 1
            if k >= n:
                if i + 1 < len(lines):
                    print("   … 后续用 lines %s %s %d <b> 读" % (repo, path, i + 2))
                break


def cmd_lines(args):
    if len(args) < 4:
        sys.exit("用法: lines <repo> <path> <a> <b>")
    repo, path = repo_arg(args[0]), args[1]
    a, b = int(args[2]), int(args[3])
    if a < 1 or b < a:
        sys.exit("行号须满足 1 <= a <= b")
    b = min(b, a + MAX_LINES - 1)
    lines = fetch_file(repo, path).splitlines()
    print("=== %s/%s · 第 %d-%d 行 / 共 %d 行" % (repo, path, a, min(b, len(lines)), len(lines)))
    for i in range(a - 1, min(b, len(lines))):
        if lines[i].strip():
            out("%4d| %s" % (i + 1, lines[i]), 180)
    if b < len(lines):
        print("   … 后续从第 %d 行起" % (b + 1))


def cmd_grep(args):
    if len(args) < 3:
        sys.exit("用法: grep <repo> <path> <正则> [上下文=2]")
    repo, path = repo_arg(args[0]), args[1]
    pat, ctx = re.compile(args[2]), int(args[3]) if len(args) > 3 else 2
    lines = fetch_file(repo, path).splitlines()
    hits = [i for i, l in enumerate(lines) if pat.search(l)]
    print("=== %s/%s · %d 处匹配 / %d 行" % (repo, path, len(hits), len(lines)))
    shown = set()
    for i in hits[:60]:
        fresh = [j for j in range(max(0, i - ctx), min(len(lines), i + ctx + 1)) if j not in shown]
        if not fresh:
            continue
        if shown:
            print("     ...")
        for j in fresh:
            out("%4d| %s" % (j + 1, lines[j]))
            shown.add(j)
    more(len(hits), 60, "收紧正则")


def cmd_sec(args):
    if len(args) < 2:
        sys.exit("用法: sec <repo> <关键词>...")
    repo = repo_arg(args[0])
    lines = api("/repos/%s/readme" % repo, raw=True).splitlines()
    heads, fence = [], ""  # 标题 (行号, 级别)；跳过代码块里的 # 注释
    for i, l in enumerate(lines):
        s = l.lstrip()
        if s[:3] in ("```", "~~~"):
            fence = "" if fence else s[:3]
        elif not fence and l.startswith("#"):
            heads.append((i, len(l) - len(l.lstrip("#"))))
    for kw in args[1:]:
        for idx, (i, lvl) in enumerate(heads):
            if kw.lower() in lines[i].lower():
                end = next((i2 for i2, lvl2 in heads[idx + 1:] if lvl2 <= lvl), len(lines))
                print("--- %s ---" % lines[i].strip())
                n = 0
                for m in lines[i + 1:end]:
                    if m.strip():
                        out("  " + m, 140)
                        n += 1
                        if n >= 40:
                            print("   … 章节较长，其余用 lines 读")
                            break
                break
        else:
            print("--- README 无标题含「%s」的章节" % kw)


COMMANDS = {"search": cmd_search, "code": cmd_code, "info": cmd_info, "tree": cmd_tree, "read": cmd_read,
            "lines": cmd_lines, "grep": cmd_grep, "sec": cmd_sec}
USAGE = __doc__.split("用法：", 1)[1]


def main(argv):
    if len(argv) < 2 or argv[1] in ("-h", "--help", "help"):
        print(USAGE.strip())
        return
    cmd = COMMANDS.get(argv[1])
    if not cmd:
        sys.exit("未知子命令: %s\n%s" % (argv[1], USAGE.strip()))
    try:
        cmd(argv[2:])
    except (ValueError, re.error) as e:
        sys.exit("参数错误: %s" % e)


if __name__ == "__main__":
    main(sys.argv)
