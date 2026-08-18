# 用 Claude Code 开发本项目的操作手册

本文档给"驾驶员"（你）看，不进 Claude 的常驻上下文。CLAUDE.md 已按官方最佳实践保持精简（每个 session 自动加载），重文档通过 `@docs/...` 按需引用。

## 一次性准备

```bash
# 安装（Node 18+ 环境）
npm install -g @anthropic-ai/claude-code
# 或参考官方文档的其他安装方式: https://docs.claude.com/en/docs/claude-code/overview

mkdir mandate && cd mandate && git init
# 把本文档包的 CLAUDE.md 和 docs/ 拷贝进仓库根目录
claude   # 启动
```

首次启动后建议在对话里运行 `/memory` 确认 CLAUDE.md 已被加载。

## 核心工作节奏（每个 milestone 重复）

1. **新 session**：`/clear`（或重新启动 claude）。上下文干净是质量的前提。
2. **进 Plan Mode**（Shift+Tab 切换或按当前版本的对应方式）：粘贴下面对应 milestone 的启动 prompt，让它先读文档、出实施方案。
3. **审方案再放行**：重点检查它是否遵守了 CLAUDE.md 的 Hard rules（尤其 fail-closed 和零密钥）。方案没问题再让它退出 Plan Mode 动手。
4. **测试先行**：prompt 里已要求先写失败测试。如果它直接写实现，打断并要求补测试。
5. **收尾三件套**：全量 `pnpm check && pnpm test` → 勾 PLAN.md checkbox + 更新"当前状态" → 写 docs/HANDOFF.md 交接段。
6. 提交 git。安全关键代码（M1/M3/M4）建议你人工过一遍 diff 再 commit。

## 各 Milestone 启动 Prompt（直接粘贴）

### M0

```
读取 @docs/PLAN.md 的 M0 和 @docs/SPEC.md 的 §6 技术选型。
先在 Plan Mode 给出脚手架方案：目录结构、各包 package.json 要点、tsconfig 引用关系、CI yaml。
方案确认后再实施。完成后按 PLAN.md 的收尾纪律执行。
```

### M1（安全核心，建议全程盯）

```
读取 @docs/SPEC.md §1（core 包全部内容）和 @docs/PLAN.md 的 M1。
严格 TDD：先为 mint/verify/attenuate/checkCaveats 写出覆盖所有失败分支的测试（全部应当失败），
给我看测试清单，我确认后再写实现。
特别注意 Hard rules #2 fail-closed 和 #3 单调衰减；P1-P4 性质测试用 fast-check。
path_prefix 必须包含 ../、绝对路径、前缀相似目录三类攻击用例。
```

### M2

```
读取 @docs/SPEC.md §4 和 @docs/PLAN.md 的 M2。
实现 policy 双编译。注意唯一事实来源约束：contextText 必须由 grants/denied 程序化生成，
写一个测试断言 contextText 中出现的每个工具名都来自 grants 或 denied。
```

### M3（安全核心，建议全程盯）

```
读取 @docs/SPEC.md §2 和 @docs/PLAN.md 的 M3。
先写 20 个恶意调用剧本的测试（篡改签名/过期/越权路径/超次/未知 caveat/symlink 逃逸等），
我确认剧本清单后再实现七步管道。管道每步的拒绝路径都要有独立测试和独立的 trace reason 码。
崩溃恢复用"trace 重放重建 callCount"实现，写 kill-restart 测试。
```

### M4

```
读取 @docs/SPEC.md §3 和 @docs/PLAN.md 的 M4。
在真实临时 git 仓库 fixture 上测试事务生命周期。
重点：commit 门的顺序是 verifier 全绿 → merge → 执行副作用队列，任何一步的失败语义要和 SPEC 一致。
不得暴露任何运行时修改 verifier 的 API（Hard rule #4）。
```

### M5

```
读取 @docs/SPEC.md §5 和 @docs/PLAN.md 的 M5。
实现五个端到端剧本（同时作为 demo 和集成测试），然后建立 trace 重放回归：
剧本 trace 存 fixtures/，pnpm replay 重放并 diff（忽略 ts 和 digest 字段）。
最后按 demo 实况重写 README Quickstart。
```

### M6

```
读取 @docs/PLAN.md 的 M6。
做变异测试抽查：逐一注释 verify 里的 6 个关键检查，验证每次至少一个测试变红，记录结果。
然后写 docs/THREAT-MODEL.md：已防的攻击逐条链接到测试文件；未防的（如 gateway 进程被攻破、
正则 DoS）诚实列出并标注计划。
```

## 项目特有的注意事项

**让 Claude Code 自己当第一个用户。** 从 M3 起，可以把 gateway 的 CLI approver 跑起来，让 Claude Code 在实现 M4/M5 时通过受限工具操作 fixture 仓库——用被开发的系统约束开发它的 agent，dogfooding 会最快暴露 contextText 写得好不好、豁免流程顺不顺。

**安全代码的 review 姿势。** M1/M3 完成后各开一个独立的 review session（/clear 后）：
```
你是安全审计员，没有参与实现。读 @docs/SPEC.md 的 §1-§2，然后审计 packages/core 与
packages/gateway 的实现：找 fail-open 路径、TOCTOU、路径规范化遗漏、签名绕过。
输出问题清单，不要改代码。
```
换一个干净上下文做审计，能避开"实现者盲区"——这本身就是我们框架里"异构交叉验证"思想的人肉版。

**上下文卫生。** 遵循官方建议：CLAUDE.md 保持精简、跨 session 知识写进 docs/ 用 @ 引用、每个 milestone /clear。HANDOFF.md 是 session 之间唯一的记忆载体，写它的质量决定下个 session 的启动速度。

**何时偏离本手册。** 手册假设你逐 milestone 顺序推进。如果你想并行（比如 M2 和 M3 无依赖），用 git worktree 开两个目录各跑一个 claude 实例即可——注意两边都会读同一份 CLAUDE.md，PLAN.md 的"当前状态"改为列出两条线。
