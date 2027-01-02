#!/usr/bin/env python3
"""privacy-guard — 脚本检查（SKILL.md §2.1）。

对要合入的 commit 逐个扫描补丁、message 与作者邮箱；也可扫全部历史或当前跟踪的文件。
只用标准库，Python ≥ 3.9。

  check.py                   # <upstream>..HEAD，upstream 自动探测
  check.py main..HEAD        # 显式范围
  check.py --all             # 全部历史，每个 commit 的补丁
  check.py --tree            # HEAD 上跟踪的文件
  check.py --selftest        # 跑规则样例

退出码：0 无泄漏 · 1 有疑似泄漏 · 2 用法或配置错误。

配置：~/.config/privacy-guard/config.json（或 --config PATH / $PRIVACY_GUARD_CONFIG）
  {"allowed_authors": ["me@example.com"], "allow_paths": ["**/fixtures/**"], "allow_values": ["…"]}
     allowed_authors —— 允许的作者邮箱（完整地址）；其余非示例域、非 noreply 的作者都会标出
行尾带 `privacy-guard: allow` 的行跳过。
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import subprocess
import sys
from collections import Counter
from dataclasses import dataclass
from typing import Callable, Optional

ALLOW_MARKER = re.compile(r"privacy-guard\s*:\s*allow", re.I)


# ── 规则 ────────────────────────────────────────────────────────────────────

@dataclass
class Hit:
    rule: str
    text: str
    start: int
    end: int
    redact: bool = False


@dataclass
class Rule:
    id: str
    rx: "re.Pattern[str]"
    skip: Optional[Callable[["re.Match[str]"], bool]] = None
    redact: bool = False


# 1 凭据 —— 固定格式
KEY_RULES = [
    ("private-key", r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    ("github-token", r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b"),
    ("api-key", r"\bsk-[A-Za-z0-9_-]{20,}\b"),
    ("slack-token", r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),
    ("aws-key", r"\bAKIA[0-9A-Z]{16}\b"),
    ("google-key", r"\bAIza[0-9A-Za-z_-]{35}\b"),
    ("jwt", r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b"),
    ("gitlab-token", r"\bglpat-[A-Za-z0-9_-]{20,}\b"),
    ("npm-token", r"\bnpm_[A-Za-z0-9]{36}\b"),
    ("zhipu-key", r"\b[0-9a-f]{32}\.[A-Za-z0-9]{16}\b"),
]

# 1 凭据 —— 赋值：<前缀_>* API_KEY / TOKEN / SECRET / PASSWORD 类变量 = 字面值（裸 KEY 多为存储键名，不收）
ASSIGN = re.compile(
    r"""(?ix)
    (?<![\w-])
    ( (?:[A-Za-z0-9]+_)* )
    ( api[_-]?key | access[_-]?key | access[_-]?token | auth[_-]?token | token | secret
     | client[_-]?secret | app[_-]?secret | signing[_-]?secret | shared[_-]?secret
     | secret[_-]?key | private[_-]?key | passw(?:or)?d | pwd )
    \s* (?: := | [:=>]+ | -> ) \s*
    ( ["']? )
    ( [^\s"',;)}\]]{6,} )
    """
)
PLACEHOLDER = re.compile(
    r"""(?ix) ^ (?:
      \$\{ | \{ | < | \[ | \(
    | os\.environ | os\.getenv | process\.env | import\.meta | env\[ | env\. | getenv | getattr
    | config | cfg | settings | options\. | self\. | this\. | req(uest)?\. | await
    | read_? | load_? | get_? | fetch_
    | type\. | schema | z\. | joi | optional | union
    | your[_-] | changeme | change_me | placeholder | example | sample | dummy | fake
    | insert | replace | todo | fixme | xxx+ | x{4,} | \*+ | _+ | ~~~ | -{3,} | \.{3,}
    | none | null | nil | true | false | undefined | unknown | redacted | masked
    | str | string | bool | int | number
    | secret | password | passwd | pwd | token | key
    ) """
)
DOTTED_REF = re.compile(r"^[A-Za-z_][A-Za-z_.]*[A-Za-z_]$")  # 无数字的点分标识符，多半是变量引用


def _assign_skip(m: "re.Match[str]") -> bool:
    v = m.group(4)
    if PLACEHOLDER.match(v) or v.endswith(("(", "[", ".")) or "(" in v:
        return True
    if v.isalpha() and v.islower():
        return True  # 纯小写字母：多半是散文或标识符，不是密钥
    key = re.sub(r"[_-]", "", (m.group(1) + m.group(2)).lower())
    if re.sub(r"[_-]", "", v.lower()) == key:
        return True
    return bool(DOTTED_REF.match(v) and "." in v)


# 2 邮箱
EMAIL = re.compile(r"(?<![\w.+-])[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![\w.-])")
EMAIL_EXCL = re.compile(
    r"@(?:example\.(?:com|org|net)|test|invalid|localhost|noreply\.github\.com|users\.noreply\.github\.com)$", re.I
)
NON_MAIL_TLD = re.compile(r"\.(?:local|localdomain|lan|internal|home|corp|intranet|priv|test|invalid|example)$", re.I)


def _email_skip(m: "re.Match[str]") -> bool:
    if EMAIL_EXCL.search(m.group(0)) or NON_MAIL_TLD.search(m.group(1)):
        return True
    return m.group(0).lower().startswith("git@") and m.string[m.end():m.end() + 1] == ":"  # scp 写法的 git 地址

# 3 IP
IPV4 = re.compile(r"(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\w.])")
IPV4_EXCL_PREFIX = ("127.", "0.", "169.254.", "192.0.2.", "198.51.100.", "203.0.113.")
# 先把「冒号分隔的十六进制串」整个抓出来（含时间、MAC），再由 _ipv6_skip 判断是不是地址
IPV6 = re.compile(r"(?<![0-9A-Fa-f:.])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Fa-f:])")


def _ipv4_skip(m: "re.Match[str]") -> bool:
    s = m.group(0)
    if all(int(o) <= 9 for o in s.split(".")):
        return True  # `3.3.4.1` 这类章节号、版本号
    return s.startswith(IPV4_EXCL_PREFIX) or s == "255.255.255.255"


def _ipv6_skip(m: "re.Match[str]") -> bool:
    s = m.group(0).lower()
    if "::" not in s and s.count(":") != 7:
        return True  # 时间、MAC 地址等不是 IPv6
    if not any(ch.isdigit() for ch in s):
        return True  # `fmt::Result` 这类路径记法
    if max((len(g) for g in s.split(":") if g), default=0) < 2:
        return True  # `2::F` 之类的模块记法
    return s in ("::", "::1") or s.startswith(("fe80:", "2001:db8:"))


# 4 家目录路径
HOME_PATH = re.compile(r"(?<![\w/])/(?:Users|home)/([A-Za-z0-9._-]+)")
GENERIC_USERS = {
    "user", "username", "usr", "me", "you", "yourname", "your-name", "name", "foo", "bar", "baz",
    "example", "alice", "runner", "runneradmin", "node", "xxx", "placeholder", "abc", "test", "demo",
}

# 5 平台 id 与手机号
PLATFORM_ID = re.compile(r"\b(?:ou|oc|om|on|cli)_[0-9a-f]{16,}\b")
PHONE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")


def _platform_id_skip(m: "re.Match[str]") -> bool:
    return len(set(m.group(0).split("_", 1)[1])) <= 3  # `cli_00000000000000f1` 这类测试假 id

# 6 内网域名后缀（.home / .internal 在代码里几乎总是属性访问，交给语义检查）
INTERNAL_HOST = re.compile(
    r"(?<![\w.-])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:local|localdomain|lan|corp|intranet|priv)(?![\w-])", re.I
)

RULES: "list[Rule]" = [Rule(id, re.compile(p), redact=True) for id, p in KEY_RULES]
RULES += [
    Rule("credential", ASSIGN, skip=_assign_skip, redact=True),
    Rule("email", EMAIL, skip=_email_skip),
    Rule("ip", IPV4, skip=_ipv4_skip),
    Rule("ip", IPV6, skip=_ipv6_skip),
    Rule("home-path", HOME_PATH, skip=lambda m: m.group(1).lower() in GENERIC_USERS),
    Rule("platform-id", PLATFORM_ID, skip=_platform_id_skip),
    Rule("phone", PHONE),
    Rule("internal-host", INTERNAL_HOST, skip=lambda m: m.group(0).lower() == "localhost.localdomain"),
]


def scan_line(line: str) -> "list[Hit]":
    if ALLOW_MARKER.search(line):
        return []
    hits: "list[Hit]" = []
    for r in RULES:
        for m in r.rx.finditer(line):
            if r.skip and r.skip(m):
                continue
            hits.append(Hit(r.id, m.group(0), m.start(), m.end(), r.redact))
    # 一个匹配完全落在另一个匹配里时只留外层（赋值里的 token 只报一次）
    hits.sort(key=lambda h: (h.start, -(h.end - h.start)))
    kept: "list[Hit]" = []
    for h in hits:
        if any(k is not h and k.start <= h.start and h.end <= k.end and (k.end - k.start) > (h.end - h.start) for k in kept):
            continue
        kept.append(h)
    return kept


def redact(text: str) -> str:
    return "****" if len(text) <= 8 else text[:3] + "…" + text[-2:]


# ── 扫描 ────────────────────────────────────────────────────────────────────

@dataclass
class Finding:
    where: str
    rule: str
    detail: str


SEP = "\x1ePG\x1e"  # argv 不能含 NUL，用记录分隔符


class Scanner:
    def __init__(self, cfg: dict, repo: str):
        self.cfg = cfg
        self.repo = repo
        self.findings: "list[Finding]" = []
        self.files: "set[str]" = set()
        self.commits = 0
        self.authors = {a.lower() for a in cfg.get("allowed_authors", [])}
        self.allow_values = [v for v in cfg.get("allow_values", []) if len(v) >= 4]

    def path_allowed(self, path: str) -> bool:
        only = self.cfg.get("only_paths")
        if only and not any(fnmatch.fnmatch(path, pat) for pat in only):
            return True
        return any(fnmatch.fnmatch(path, pat) for pat in self.cfg.get("allow_paths", []))

    def emit(self, where: str, hit: Hit) -> None:
        if any(v in hit.text or hit.text in v for v in self.allow_values):
            return
        self.findings.append(Finding(where, hit.rule, redact(hit.text) if hit.redact else hit.text))

    def line(self, where: str, text: str) -> None:
        for h in scan_line(text):
            self.emit(where, h)

    def author(self, sha: str, email: str) -> None:
        e = email.strip().lower()
        if not EMAIL.search(e):
            self.findings.append(Finding(f"({sha}) author", "author-email", e or "(空)"))
        elif not EMAIL_EXCL.search(e) and e not in self.authors:
            self.findings.append(Finding(f"({sha}) author", "author-email", e))

    # commit 范围：每个 commit 的补丁、message、作者
    def log(self, revspec: Optional[str]) -> None:
        args = ["log", "-p", "--unified=0", "--no-color", "-M", f"--format={SEP}%H\x1f%an\x1f%ae\x1f%B"]
        if revspec:
            args.append(revspec)
        r = self.git(*args)
        if r.returncode:
            raise SystemExit(f"git log 失败：{r.stderr.strip()}")
        for chunk in r.stdout.split(SEP):
            if not chunk.strip():
                continue
            self.commits += 1
            lines = chunk.splitlines()
            first = next((i for i, l in enumerate(lines) if l.startswith("diff --git ")), len(lines))
            h, _, rest = lines[0].partition("\x1f")
            _, _, rest = rest.partition("\x1f")  # 跳过作者名
            ae, _, msg = rest.partition("\x1f")
            sha = h[:8]
            for i, l in enumerate([msg] + lines[1:first], 1):
                self.line(f"({sha}) message:{i}", l)
            self.author(sha, ae.strip())
            cur: Optional[str] = None
            newline: Optional[int] = None
            for l in lines[first:]:
                if l.startswith("diff --git "):
                    parts = l[len("diff --git "):].split(" ")
                    for p in (parts[0], parts[-1]):
                        if p.startswith(("a/", "b/")):
                            self.line("(path)", p[2:])
                elif l.startswith("+++ "):
                    p = l[4:]
                    if p.startswith('"') and p.endswith('"'):
                        p = p[1:-1]
                    cur = None if p == "/dev/null" else p[2:] if p.startswith("b/") else p
                    if cur and self.path_allowed(cur):
                        cur = None
                    if cur:
                        self.files.add(cur)
                elif l.startswith("@@ "):
                    m = re.match(r"@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@", l)
                    newline = int(m.group(1)) if m else None
                elif l.startswith("+"):
                    if cur is not None and newline is not None:
                        self.line(f"{cur}:{newline}", l[1:])
                    if newline is not None:
                        newline += 1
                elif l.startswith(("-", "\\")):
                    pass
                elif newline is not None:
                    newline += 1

    # 当前跟踪的文件
    def tree(self) -> None:
        r = self.git("ls-files", "-z")
        if r.returncode:
            raise SystemExit(f"git ls-files 失败：{r.stderr.strip()}")
        for p in filter(None, r.stdout.split("\0")):
            if self.path_allowed(p):
                continue
            self.files.add(p)
            self.line("(path)", p)
            full = os.path.join(self.repo, p)
            try:
                data = os.readlink(full).encode() if os.path.islink(full) else open(full, "rb").read(4 * 1024 * 1024)
            except OSError:
                continue
            if b"\0" in data[:8192]:
                continue
            for i, l in enumerate(data.decode("utf-8", "replace").splitlines(), 1):
                self.line(f"{p}:{i}", l)

    def git(self, *args: str) -> "subprocess.CompletedProcess[str]":
        return subprocess.run(["git", "-C", self.repo, *args], capture_output=True, text=True, errors="replace")


def detect_range(repo: str) -> Optional[str]:
    b = subprocess.run(["git", "-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], capture_output=True, text=True).stdout.strip()
    for cand in ("@{u}",) + tuple(f"{r}/{b}" for r in ("github", "origin", "upstream", "pi")):
        ok = subprocess.run(["git", "-C", repo, "rev-parse", "--verify", "--quiet", cand], capture_output=True).returncode == 0
        if ok:
            return f"{cand}..HEAD"
    return None


def load_config(path: Optional[str]) -> "tuple[dict, str]":
    p = path or os.environ.get("PRIVACY_GUARD_CONFIG") or os.path.expanduser("~/.config/privacy-guard/config.json")
    if not os.path.exists(p):
        return {"allowed_authors": [], "allow_paths": [], "allow_values": []}, p
    try:
        with open(p, encoding="utf-8") as f:
            cfg = json.load(f)
    except (OSError, ValueError) as e:
        raise SystemExit(f"配置读取失败 {p}：{e}")
    return cfg, p


# ── 自检（样例拆开拼接，避免本文件被自己命中） ──────────────────────────────

SELFTEST = [
    # (期望规则 or None, 样例行)
    ("credential", 'GITHUB_TOKEN = "ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789"'),
    (None, 'api_key = "changeme"'),
    (None, "password: Type.String({ min_length: 8 })"),
    (None, "const token = process.env.GITHUB_TOKEN;"),
    (None, "token = token;"),
    (None, "client_secret: ${{ secrets.CLIENT_SECRET }}"),
    (None, "let next_token = lexer.next();"),
    (None, "const token = ensureToken(paths.token);"),
    (None, 'const LIVENESS_REGISTRY_KEY = "@scope/pi-web/session-liveness/v1"'),
    (None, "rows.sort(key=lambda r: r.name)"),
    (None, "ttft: 'Time to first token: request sent'"),
    (None, "const key = `${r.provider}/${r.limit}`;"),
    ("aws-key", 'AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7' + 'EXAMPLE"'),
    (None, "OPENAI_API_KEY = os.environ['OPENAI_API_KEY']"),
    ("credential", "password=hunter2secure"),  # privacy-guard: allow — a fixture the selftest expects to be flagged
    ("zhipu-key", "Authorization: Bearer 0123456789abcdef0123456789abcdef" + ".AbCdEf0123456789"),
    ("email", "联系 bob.smith@" + "some-corp.cn"),
    (None, "contact: bob@example.com"),
    (None, "noreply: users.noreply.github.com"),
    ("ip", "host = 192.168." + "1.10"),
    (None, "listen 127.0.0.1:8080"),
    (None, "### 3.3.4.1 验收标准"),
    ("ip", "见 10." + "0.0.1"),
    (None, "page_token: pageToken"),
    (None, "USER node\nWORKDIR /home/node/app"),
    (None, "见 192.0.2.1（文档用地址）"),
    ("ip", "addr 2409:8a20:1234:5678:" + ":1/64"),
    (None, "time 23:05:00"),
    (None, "mac aa:bb:cc:dd:ee:ff"),
    (None, "use mod::v2::" + "Foo"),
    ("ip", "dns 2001:4860:4860:" + ":8888"),
    (None, "path std::fmt::Result"),
    (None, "git clone git@github.com:owner/repo.git"),
    (None, "git clone ssh://git@example.com/owner/repo.git"),
    ("home-path", "cd /Users/" + "jdoe/projects"),
    (None, "cd /Users/alice/projects"),
    (None, "runs-on /home/runner/work"),
    ("platform-id", "owner: ou_" + "0123456789abcdef0123456789abcdef"),
    (None, "appId: cli_" + "00000000000000f1"),
    (None, "appId: cli_" + "1111111111111111"),
    ("phone", "电话 1380013" + "8000"),
    (None, "ts 1700000000000"),
    ("internal-host", "ssh pi@raspberrypi." + "local"),
    ("internal-host", "ssh admin@build" + ".corp"),
    (None, "const h = cfg.home; const e = process.env.HOME;"),
    (None, "see https://example.com/docs"),
    (None, 'GITHUB_TOKEN = "ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789"  # privacy-guard: allow'),
]


def selftest() -> int:
    bad = 0
    for want, line in SELFTEST:
        got = {h.rule for h in scan_line(line)}
        ok = (got == {want}) if want else not got
        if not ok:
            bad += 1
            print(f"  ✗ {line!r}: 期望 {want or '无命中'}，得到 {sorted(got) or '无命中'}")
    print(f"selftest：{len(SELFTEST) - bad}/{len(SELFTEST)} 通过")
    return 1 if bad else 0


# ── 入口 ────────────────────────────────────────────────────────────────────

def main(argv: "list[str]") -> int:
    ap = argparse.ArgumentParser(description="privacy-guard 脚本检查")
    ap.add_argument("range", nargs="?", help="git 范围，如 main..HEAD；默认自动探测上游")
    ap.add_argument("--repo", default=".", help="仓库路径，默认当前目录")
    ap.add_argument("--all", action="store_true", help="全部历史")
    ap.add_argument("--tree", action="store_true", help="HEAD 上跟踪的文件（单独用则只扫文件）")
    ap.add_argument("--config", help="配置文件路径")
    ap.add_argument("--selftest", action="store_true", help="跑规则样例后退出")
    ap.add_argument("--mark", action="store_true", help="给当前文件里的命中行自动加行尾 allow 标记（需配合 --tree）")
    ap.add_argument("--only", action="append", default=[], metavar="GLOB", help="--tree 只扫匹配的路径（fork 仓用来限定到自己的目录，可重复）")
    a = ap.parse_args(argv)

    if a.selftest:
        return selftest()
    repo = os.path.abspath(a.repo)
    if subprocess.run(["git", "-C", repo, "rev-parse", "--git-dir"], capture_output=True).returncode:
        print(f"不是 git 仓库：{repo}", file=sys.stderr)
        return 2
    cfg, cfg_path = load_config(a.config)
    if a.only:
        cfg = dict(cfg)
        cfg["only_paths"] = a.only
    s = Scanner(cfg, repo)

    parts: "list[str]" = []
    if not a.tree or a.all:
        rev: Optional[str] = None
        if not a.all:
            rev = a.range or detect_range(repo)
            if not rev:
                print("无法确定上游：请显式给范围，如 main..HEAD", file=sys.stderr)
                return 2
        s.log(rev)
        parts.append("全部历史" if a.all else rev)
    if a.tree:
        s.tree()
        parts.append("跟踪的文件")

    print(f"privacy-guard · {' + '.join(parts)} · {s.commits} commits · {len(s.files)} files · 配置 {cfg_path}")
    if a.mark:
        return mark(s, repo)
    if not s.findings:
        print("✅ 脚本检查通过")
        return 0
    by = Counter(f.rule for f in s.findings)
    print(f"❌ {len(s.findings)} 处疑似泄漏：" + " · ".join(f"{k} {v}" for k, v in sorted(by.items())))
    for f in s.findings[:200]:
        print(f"  {f.where:<44} [{f.rule}] {f.detail}")
    if len(s.findings) > 200:
        print(f"  … 还有 {len(s.findings) - 200} 处")
    print("处理后再推送。确认不是泄漏的：行尾加 `privacy-guard: allow`，或写进配置的 allow_paths / allow_values。")
    return 1


# ── --mark：命中行加 allow 标记 ───────────────────────────────────────────────

COMMENT = {".ts": "//", ".tsx": "//", ".js": "//", ".mjs": "//", ".cjs": "//", ".jsonc": "//",
            ".py": "#", ".sh": "#", ".yaml": "#", ".yml": "#", ".toml": "#", ".rb": "#", ".cfg": "#", ".ini": "#", ".env": "#"}
BLOCK_COMMENT = {".md": ("<!--", "-->"), ".html": ("<!--", "-->"), ".css": ("/*", "*/")}


def mark(s: Scanner, repo: str) -> int:
    """只处理 `path:line` 形式的命中；加完标记的行不再命中，再跑一次 check 即为 0。"""
    by_file: "dict[str, set[int]]" = {}
    for f in s.findings:
        m = re.fullmatch(r"(.+):(\d+)", f.where)
        if m:
            by_file.setdefault(m.group(1), set()).add(int(m.group(2)))
    n = 0
    for path, linenos in by_file.items():
        ext = os.path.splitext(path)[1].lower()
        if ext in COMMENT:
            suffix = f"  {COMMENT[ext]} {ALLOW_MARKER.pattern.split(chr(92))[0]}: allow"
        elif ext in BLOCK_COMMENT:
            suffix = f"  {BLOCK_COMMENT[ext][0]} {ALLOW_MARKER.pattern.split(chr(92))[0]}: allow {BLOCK_COMMENT[ext][1]}"
        else:
            print(f"  跳过（不认识注释语法）：{path}")
            continue
        full = os.path.join(repo, path)
        with open(full, encoding="utf-8") as fh:
            lines = fh.read().split("\n")
        for ln in linenos:
            i = ln - 1
            if i < len(lines) and not ALLOW_MARKER.search(lines[i]):
                lines[i] = lines[i].rstrip() + suffix
                n += 1
        with open(full, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines))
        print(f"  {path}: {len(linenos)} 行")
    print(f"已标记 {n} 行。重新跑 check 确认；多行字符串里的行请人工复核。")
    return 0 if n == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
