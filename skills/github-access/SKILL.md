---
name: github-access
description: 需要 GitHub 时使用——看某开源项目源码、参考业界实现、竞品分析、方案设计、找现成软件或库、查已装软件的源码。把模糊需求定位到具体仓库（<owner>/<repo>），并按简单、少依赖、稳定的顺序给出访问通道（直连 blobless clone、GitHub API 脚本、ZRead MCP、gcore jsDelivr、gh-proxy.com）。凡提到源码、开源、GitHub、参考实现即触发。
---

# github-access

## 何时用

凡是需要软件的地方——软件开发、参考业界实现、竞品分析、方案设计、用三方库、按功能找软件——**第一反应是 GitHub**。

## 找

目标是把需求变成 <owner>/<repo>，按输入形状取路：
- 点名项目 → `python3 scripts/gh.py search "<名>"`，取 star 最高、描述相符的；脚本不通则 web 搜 "<名> github"
- 按功能找 → `python3 scripts/gh.py search "<关键词>"`（可 topic: 前缀）；web 搜 site:github.com 兜底
- 已装的软件/库 → pip show / npm view / brew info 的 Repository 字段
核实：描述对题、活跃度（最近提交）、star 数。

## 访问

确定 <owner>/<repo> 后按下序试，取第一条通的作为本会话的访问方式，之后不再重探。
- 直连：`git clone --depth 1 --filter=blob:none --no-checkout https://github.com/<owner>/<repo>.git`
  ——只拉目录树，读文件 `git -C <目录> show HEAD:<path>`；clone 到临时目录、看完即删；
  GitHub 各域名独立，raw 被墙时 clone 仍常通。
- GitHub API 脚本：`python3 scripts/gh.py`（本 skill 的 `scripts/`）——`search` 搜仓库、`code` 跨仓搜代码、`info` 仓库概况、
  `tree` 目录树（可按正则筛）、`read`/`lines`/`grep` 读单文件、`sec` 取 README 章节；
  走 api.github.com，token 自动读 `~/.config/gh/hosts.yml`——各域名独立，页面被墙时它常通。
- ZRead MCP：`search_doc` 仓库内搜文档与代码、`get_repo_structure` 目录树、`read_file` 单文件；
  智谱服务端代访问 GitHub，与本机网络无关；已配在 `~/.pi/agent/mcp.json`，大文件偶尔超时，重试即可。
- gcore jsDelivr：`https://gcore.jsdelivr.net/gh/<owner>/<repo>@<branch>/<path>` 读单文件；
  CDN 直连，不碰 GitHub；主站与 fastly 端点已被墙，只有 gcore 端点通。
- gh-proxy.com：`https://gh-proxy.com/https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<path>`
  读单文件；社区镜像，同类站寿命短，用前先探测，失败即止不重试。
