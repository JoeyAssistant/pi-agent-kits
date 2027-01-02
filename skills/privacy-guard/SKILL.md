---
name: privacy-guard
description: 把代码合入公开代码仓库之前使用——"推送"、"上库"、"push 到 GitHub"、"提交到公开代码仓库"。先做脚本检查和语义检查，无泄漏才推送。
---

# privacy-guard

## 1 原则

公开代码仓库是推送后任何人可见的仓库。合入的内容要经得起任何人看。

合入前做两项检查：脚本检查查模式，语义检查查含义。

无法判断是否算泄漏的，不自行修改或删除，逐条列出交用户判断。

## 2 Checklist

### 2.1 脚本检查项

由 `scripts/check.py` 对 diff、commit message 与作者邮箱逐行匹配。

1. 凭据：私钥、token、密钥，以及 `KEY` / `TOKEN` / `SECRET` / `PASSWORD` 类变量的赋值；占位符除外
2. 邮箱地址；示例域与 noreply 地址除外
3. IP 地址；回环与文档用地址除外
4. 带用户名的家目录路径（`/Users/`、`/home/`）
5. 平台 id 与手机号（如飞书 `ou_` / `oc_` 前缀、`1[3-9]` 开头的 11 位号码）
6. 内网域名后缀（`.local` / `.lan` / `.corp` / `.intranet`）
7. commit message 按以上各项检查；作者邮箱不在允许列表时标出

### 2.2 语义检查项

由 agent 阅读 diff 与 commit message 判断，脚本无法覆盖。

1. 人名：除仓库作者外，任何真实姓名或可定位到具体人的称呼
2. 私人代号：个人项目、系统、组件的名称，以及它们之间的关系（拓扑、分工）
3. 私人数字：金额、收入、健康指标、成绩等与个人相关的数值
4. 内网主机名（含 `.home`、`.internal` 后缀）与 ssh 别名
5. 措辞不得带入作者的私人处境
6. 以上各项在非代码位置同样算：示例、注释、README、图示、测试数据、路径名

### 2.3 法务项

同样靠语义检查，单列是为了换一个角度想：不是「这是谁的隐私」，而是「这有没有法律后果」。

1. 职务作品与雇主内部信息：雇佣关系期间或用雇主资源产出的代码、文档、工具名
2. 许可证：拷贝来的代码、文档、资产保留署名与许可证，且与仓库许可证兼容
3. 第三方条款：抓取的数据、API 用法、逆向得来的内容是否违反服务条款
4. 他人个人信息：须本人同意才能公开；未成年人的信息属敏感个人信息

## 3 流程

1. 定范围：默认只扫待合入的 commit（fork 仓必须如此，否则全是上游的命中）；要扫当前文件时 fork 仓加 `--tree --only '<自己的目录>/**'`，自己的仓首次可用 `--all` 做一次全量
2. 脚本检查：`python3 scripts/check.py`。有命中先逐条处理；测试夹具里的假值用 `--tree --mark` 自动加行尾 `privacy-guard: allow`，加完看一眼 diff
3. 语义检查：读 `git diff <upstream>..HEAD` 与 commit message，按 2.2、2.3 逐条判断；只报告，不修改
4. 汇报，分三级：🔴 必须处理 · 🟡 需用户确认 · ✅ 无泄漏；🔴 与 🟡 都附位置与修法
5. 无 🔴、🟡 已逐条确认，才推送到各 remote；推完用 `ls-remote` 或 API 复核，push 的回执不可信
   - GitHub 的 https 推送没有凭据助手时，用 Basic 头注入 token（bearer 头会报 could not read Username）：
     `git -c http.extraheader="Authorization: Basic $(printf 'x-access-token:%s' "$TOKEN" | base64)" push github main`，token 从 `gh` 的配置（`~/.config/gh/hosts.yml`）或环境变量取，不落盘
6. 发现 checklist 没覆盖的泄漏类型，按 §4 当天补上


## 4 维护

- checklist 只记类别，不记实例：实例本身是泄漏，记在仓库之外
- 每次真实泄漏（含被用户指出的），当天把类别加进 2.2 或 2.3；脚本能查的，同时加进 `scripts/check.py` 和自检
- 误报的处理顺序：成类的先改规则，个别夹具再加行尾标记，最后才用配置放行
