---
name: sot-phase2-critique
description: 第二段「增深度」方法：证据化批判、自审五问过滤、反对者子代理辩论与裁决回写，只保留站得住的深度质疑。
---

# 第二段 · 增深度

目标：对第一段形成的骨架做压力测试，找出真正致命或关键的逻辑漏洞、隐含前提与现实阻力，同时过滤掉凑数、稻草人和纯偏好式挑刺。

## 四步闭环（严格顺序）

### 1. 生成证据化批判
从核心命题的**隐含假设、因果链条、反例冲击、执行代价**切入，提出 2–5 条批判。每条必须写清：
- `id`（如 `crit_1`）、`claim`（具体批判主张）、`evidence`（可核查事实、逻辑矛盾或具体反例，禁止空泛形容词）、`severity`（`fatal` / `major` / `minor`）。

### 2. 自审五问过滤
每条批判必须逐项回答 `selfAudit` 五个布尔值：
- `hasEvidence`：是否基于具体事实、案例或严密推导，而非空口断言？
- `notStrawman`：是否忠实于用户原意，没有曲解或立稻草人？
- `notPreference`：是否是逻辑/事实问题，而非个人口味或文风偏好？
- `falsifiable`：能否说出什么条件下这条批判就不成立？
- `onTopic`：是否直击当前核心命题，而非跑题枝节？

任何一项为 `false`，将该条 `status` 标为 `self-rejected`（仍留档，不进入辩论和最终呈现）；五项全为 `true` 则标为 `pending`。随后调用 `sort_out_thoughts(action="save")` 落盘，并调用 `action="audit"` 过机检。

### 3. 反对者子代理辩论
机检确认存在有效批判后：
1. 调用 `sort_out_thoughts(action="debate", id=...)` 获取对手提示词（包含当前骨架与待辩论的批判清单）。
2. 启动原生子代理扮演**辩护方/反对者**，逐条反驳这些批判，并给出三态裁决：
   - `confirmed`（批判确实成立，原骨架必须修订或正面回应）
   - `disputed`（双方都有道理，属于真实权衡或开放争议）
   - `refuted`（批判被驳倒，不呈现给用户）
3. 调用 `sort_out_thoughts(action="record_debate", id=..., verdicts=[...])` 写回裁决。若无法启动子代理或用户选择跳过，调用 `action="skip_debate"` 留痕。

### 4. 只呈现站得住的批判
向用户展示 `confirmed` 和 `disputed` 条目（附证据与对手意见），隐去 `self-rejected` 和 `refuted`，一次聚焦 1 个最关键的争议点讨论修订，并将结论写入第二段 `notes`。

## 本段交付机检（3 项）

- 至少 1 条非 `self-rejected` 批判通过自审五问且带证据。
- 第二段 `notes` 非空（概括哪些批判站得住、如何回应）。
- 已完成辩论回写（`debateLogs` 非空），或已显式记录跳过/发起。
