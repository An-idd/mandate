# Mandate Engineering — Project Memory

> Tagline: "From guardrails to mandates." 权限是挣来的，不是配置出来的。

## What this is

一个为 AI agent 提供**授权语义层**的 TypeScript monorepo：签名能力凭证（capability tokens with caveats）+ 事务化执行（verify-then-commit）+ 轨迹账本（为后续动态信任与规则演化供数）。宿主无关：核心包不依赖任何 harness，pi/dsh 只是适配器。

- 完整技术规格: @docs/SPEC.md
- 实施计划与验收标准: @docs/PLAN.md
- 架构决策记录: docs/ADR/ 目录（按需读取，不要每次都加载）

## Commands

```bash
pnpm install
pnpm build              # 构建所有包 (tsc -b)
pnpm test               # vitest run（所有包）
pnpm test:watch         # vitest watch
pnpm -F @mandate/core test   # 只测单个包
pnpm check              # lint + typecheck + format 检查
pnpm demo:gateway       # 跑 examples/ 里的端到端演示
```

## Repo layout

```
packages/
  core/        # @mandate/core    — token 铸造/校验、policy schema、trace 事件类型。零 IO，纯函数优先
  gateway/     # @mandate/gateway — 工具调用拦截、caveat 求值、路径重写、trace 落盘
  workspace/   # @mandate/workspace — git worktree 事务、verifier 门、副作用队列
  compiler/    # @mandate/compiler — policy YAML → {凭证参数, 可读约束文本} 双编译
adapters/      # pi / dsh 适配器（Phase 1 后期才动）
examples/      # 可运行的端到端 demo
policies/      # 示例 policy 文件（也是测试 fixture）
docs/          # SPEC / PLAN / ADR / 会话交接记录
```

## Hard rules（安全不变量，任何改动不得违反）

1. **零密钥**：真实密钥（API key、token）只允许出现在 gateway 进程；core/workspace/compiler 及一切 agent 侧代码禁止读取密钥类环境变量。测试里用 `TEST_` 前缀假密钥。
2. **fail-closed**：gateway 校验逻辑任何异常路径必须落在"拒绝"，禁止 catch 后放行。新增 caveat 类型必须先写"未知 caveat → 拒绝"的测试。
3. **凭证单调衰减**：`attenuate()` 只能加约束不能减。这是类型层 + 运行时双重保证，改动 token 结构必须保持此性质并补性质测试（fast-check）。
4. **verifier 独立**：workspace 包不得提供任何"由执行方修改 verifier 配置"的 API。verifier 定义只从 policies/ 读取。
5. **trace 只追加**：TraceEvent 只能 append，禁止 update/delete。schema 变更只允许加可选字段（向后兼容），变更需在 docs/ADR/ 记录。

## Conventions

- TypeScript strict；ESM only；Node >= 20；包管理 pnpm workspaces
- 运行时校验一律用 zod，schema 与类型同源（`z.infer`）
- 测试驱动：先写失败测试再实现；安全相关逻辑（token、caveat、事务提交）要求分支覆盖 100%
- 错误用 Result 风格返回（`{ ok: true, value } | { ok: false, reason }`），gateway 内不用异常做控制流
- 不引入重依赖：加密用 node:crypto，git 操作用 execa 调 CLI，禁止引入 ORM/框架
- commit 遵循 conventional commits；每完成 PLAN.md 一个 milestone 勾掉对应 checkbox 并更新"当前状态"一节

## Workflow notes

- 大改动先进 Plan Mode 出方案，确认后再动手
- 每个 milestone 单独开 session（/clear），开工先读 @docs/PLAN.md 的当前状态一节
- 完成 milestone 后：跑全量测试 → 勾 checkbox → 写一段简短交接到 docs/HANDOFF.md（本次做了什么/坑/下一步）
