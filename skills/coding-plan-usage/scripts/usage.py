#!/usr/bin/env python3
"""查询智谱 GLM Coding Plan 与 MiniMax Coding Plan 的余量。

- 零第三方依赖，只用 Python 标准库。
- key 读取顺序：环境变量 > pi 的 auth.json（PI_CODING_AGENT_DIR 可改目录）。永不打印 key。
- 任一家失败不影响另一家；--json 输出原始结构，默认输出中文表格。
- 退出码：0 两家都成功；1 至少一家失败（错误写在表里）。

用法：
  usage.py            # 两家，表格
  usage.py --provider glm|minimax
  usage.py --json
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

GLM_QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit"
MINIMAX_REMAINS_URL = "https://api.minimaxi.com/v1/token_plan/remains"
TIMEOUT_S = 20

# 智谱 limits[].unit 的含义（接口未给文案，按观察与社区实现标注）
GLM_UNIT = {3: "小时", 6: "周", 5: "月"}


def agent_dir() -> Path:
    return Path(os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi" / "agent")


def load_key(provider_env: str, auth_key: str) -> str | None:
    env = os.environ.get(provider_env)
    if env:
        return env
    f = agent_dir() / "auth.json"
    try:
        d = json.loads(f.read_text())
        v = d.get(auth_key)
        if isinstance(v, dict) and isinstance(v.get("key"), str):
            return v["key"]
    except Exception:
        return None
    return None


def http_json(url: str, headers: dict) -> dict:
    req = urllib.request.Request(url, headers={**headers, "Accept": "application/json", "User-Agent": "pi-coding-plan-usage"})
    with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:
        return json.loads(r.read())


def fmt_ms(ms: int, now: float) -> str:
    """毫秒时间戳 → 「MM-DD HH:MM（还有 Xh Ym）」"""
    t = dt.datetime.fromtimestamp(ms / 1000)
    left = ms / 1000 - now
    h, m = divmod(int(left // 60), 60)
    d, h = divmod(h, 24)
    if d:
        left_s = f"{d} 天 {h} 小时" if h else f"{d} 天"
    elif h:
        left_s = f"{h} 小时 {m} 分" if m else f"{h} 小时"
    else:
        left_s = f"{m} 分钟"
    return f"{t:%m-%d %H:%M}（还有 {left_s}）"


def bar(remaining: int | None) -> str:
    if remaining is None:
        return ""
    used = max(0, min(100, 100 - remaining))
    n = used // 10
    return "█" * n + "░" * (10 - n)


def warn(remaining: int | None) -> str:
    if remaining is None:
        return ""
    return " 🔴 已见底" if remaining <= 10 else (" 🟡 偏紧" if remaining <= 25 else "")


def query_glm(now: float) -> list[dict]:
    key = load_key("ZHIPU_API_KEY", "zai-coding-cn")
    if not key:
        raise RuntimeError("未找到智谱 key（环境变量 ZHIPU_API_KEY 或 ~/.pi/agent/auth.json 的 zai-coding-cn）")
    d = http_json(GLM_QUOTA_URL, {"Authorization": key})
    if not d.get("success"):
        raise RuntimeError(f"接口返回失败：{d.get('msg')}")
    data = d.get("data") or {}
    level = data.get("level", "?")
    rows = []
    for lim in data.get("limits", []):
        t = lim.get("type")
        reset = lim.get("nextResetTime")
        if t == "TOKENS_LIMIT":
            unit = GLM_UNIT.get(lim.get("unit"), f"unit{lim.get('unit')}")
            n = lim.get("number")
            label = f"{unit}窗口" if n == 1 else f"{n} {unit}窗口"
            pct = lim.get("percentage")
            rows.append({"name": label, "used": f"{pct}%", "remaining_pct": 100 - pct if pct is not None else None,
                         "detail": f"已用 {pct}%", "reset": fmt_ms(reset, now) if reset else "?"})
        elif t == "TIME_LIMIT":
            unit = GLM_UNIT.get(lim.get("unit"), f"unit{lim.get('unit')}")
            total, used, rem = lim.get("usage"), lim.get("currentValue"), lim.get("remaining")
            detail = " · ".join(f"{u.get('modelCode')} {u.get('usage')}" for u in lim.get("usageDetails", []))
            rows.append({"name": (f"MCP 工具（每{unit} {total} 次）" if lim.get("number") == 1 else f"MCP 工具（每 {lim.get('number')} {unit} {total} 次）"), "used": f"{used} 次",
                         "remaining_pct": round(rem / total * 100) if total else None,
                         "detail": f"剩 {rem} 次 · {detail}", "reset": fmt_ms(reset, now) if reset else "?"})
    order = {"5 小时窗口": 0}
    rows.sort(key=lambda r: (0 if "窗口" in r["name"] and "MCP" not in r["name"] else 1, 0 if r["name"] in order else 1))
    return {"level": level, "rows": rows}


def query_minimax(now: float) -> list[dict]:
    key = load_key("MINIMAX_API_KEY", "minimax-cn")
    if not key:
        raise RuntimeError("未找到 MiniMax key（环境变量 MINIMAX_API_KEY 或 ~/.pi/agent/auth.json 的 minimax-cn）")
    d = http_json(MINIMAX_REMAINS_URL, {"Authorization": f"Bearer {key}"})
    if (d.get("base_resp") or {}).get("status_code", 0) != 0:
        raise RuntimeError(f"接口返回失败：{(d.get('base_resp') or {}).get('status_msg')}")
    rows = []
    for m in d.get("model_remains", []):
        name = m.get("model_name", "?")
        if name not in ("general", "video", "speech", "music", "image"):
            continue
        label = {"general": "通用模型"}.get(name, name)
        pct_i = m.get("current_interval_remaining_percent")
        pct_w = m.get("current_weekly_remaining_percent")
        status = m.get("current_interval_status")
        if status == 3 and (pct_i or 0) >= 100:
            note = "（本窗口未使用）"
        else:
            note = ""
        rows.append({"name": f"{label} · 当前窗口", "used": f"{100 - pct_i}%" if pct_i is not None else "?", "remaining_pct": pct_i,
                     "detail": f"剩 {pct_i}%{note}", "reset": fmt_ms(m["end_time"], now) if m.get("end_time") else "?"})
        rows.append({"name": f"{label} · 本周", "used": f"{100 - pct_w}%" if pct_w is not None else "?", "remaining_pct": pct_w,
                     "detail": f"剩 {pct_w}%", "reset": fmt_ms(m["weekly_end_time"], now) if m.get("weekly_end_time") else "?"})
    return {"rows": rows}


def render(results: dict[str, dict], now: float) -> str:
    out = [f"📦 Coding Plan 余量 · {dt.datetime.now():%m-%d %H:%M}"]
    for provider, res in results.items():
        title = {"glm": "智谱 GLM" + (f" · {res['level']}" if res.get("level") else ""), "minimax": "MiniMax"}.get(provider, provider)
        out.append(f"\n**{title}**")
        if "error" in res:
            out.append(f"  ❌ {res['error']}")
            continue
        for r in res["rows"]:
            rp = r.get("remaining_pct")
            out.append(f"  {r['name']:<24} {bar(rp)} {r['detail']}{warn(rp)}")
            out.append(f"  {'':<24} 重置 {r['reset']}")
    return "\n".join(out)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--provider", choices=["glm", "minimax"], help="只查一家")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    a = ap.parse_args()
    now = dt.datetime.now().timestamp()
    results: dict[str, dict] = {}
    for p, fn in (("glm", query_glm), ("minimax", query_minimax)):
        if a.provider and a.provider != p:
            continue
        try:
            results[p] = fn(now)
        except urllib.error.HTTPError as e:
            results[p] = {"error": f"HTTP {e.code}：{e.read()[:200].decode('utf8', 'ignore')}"}
        except Exception as e:  # noqa: BLE001
            results[p] = {"error": str(e)}
    if a.json:
        print(json.dumps(results, ensure_ascii=False, indent=2))
    else:
        print(render(results, now))
    return 0 if all("error" not in v for v in results.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
