# 怎么拆分 OKR

## 整体视图

```
O
  KR1  ──→  Agent A · 子 KR
       ──→  Agent B · 子 KR
  KR2  ──→  Agent C · 子 KR
  KR3  ──→  Agent D · 子 KR
       ──→  Agent E · 子 KR
       ──→  Agent F · 子 KR
```

O 下设一组 KR，由 owner 持有；每条 KR 拆成若干子 KR，分给参与该 KR 的 Agent。

## 拆分

- 每个 Agent 承担该 KR 的一个子 KR，并对它负责到底
- 子 KR 之间分工不重叠，合起来覆盖整条 KR
- 子 KR 按 `okr-principles.md`「如何写好 KR」编写
- 子 KR 合起来不能覆盖整条 KR 时，提交讨论

## 验收

- Agent 负责子 KR 的闭环，owner 验收 KR
- owner 验收 KR 的方式：每个子 KR 都达成，则 KR 达成

## 存储

每个 Agent 的工作目录下有一个 `okr/` 目录，每个 O 一个 md 文件，文件里存这个 O 的 OKR 内容和进展。文件名：`<季度>-<序号>-<slug>.md`，如 `2027q1-o1-create-value.md`。

```markdown
# <O>

## KR

<owner 的 KR，只列与本 Agent 相关的>

## 子 KR

<本 Agent 的子 KR，每条标明对应的 KR>

## 进展

<每周检查的记录，格式见 `okr-followup.md` 2.1>
```
