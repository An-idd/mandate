# 实施计划 (Phase 1)

规则：每个 milestone 一个独立 Claude Code session。完成即勾选、更新"当前状态"、写 HANDOFF.md。**验收标准全部满足才算完成，测试通过只是其中一项。**

## 当前状态

> 下一个 milestone: M6（加固与收尾）
> 最近交接: docs/HANDOFF.md — M5 端到端 demo 完成（2026-08-18）

---

## M0 — 脚手架（半天）

- [x] pnpm workspace 初始化，四个包 + examples 的空骨架，tsc -b 引用链接通
- [x] vitest / oxlint(或 eslint) / prettier / tsconfig strict 全部就位，`pnpm check` 与 `pnpm test` 绿
- [x] CI（GitHub Actions）：install → check → test
- [x] 每个包一个冒烟测试（导出一个常量并断言），确认测试基建真的在跑

验收：新 clone 后 `pnpm install && pnpm check && pnpm test` 一次通过。

## M1 — core: token 铸造/校验/衰减（1-2 天）

- [x] canonicalize + mint + verify，覆盖 VerifyFailure 全部分支
- [x] attenuate 及其错误分支（延长 TTL、空操作等被拒）
- [x] checkCaveats：全部 caveat kind 的正反用例；path_prefix 必须覆盖 `../`、绝对路径、前缀相似（/workspace-evil）三类攻击用例
- [x] fast-check 性质测试 P1–P4（见 SPEC 1.3）
- [x] Trace 事件类型 + serialize/parse + 向后兼容测试（多余字段可解析）

验收：`pnpm -F @mandate/core test` 全绿；token/caveat 相关文件分支覆盖 100%（vitest coverage 报告为证）；性质测试各跑 ≥ 1000 case。

## M2 — compiler: policy 双编译（1 天）

- [x] policy YAML 的 zod schema 与解析，非法 policy 报错信息可读
- [x] compile()：grants / denied / verifiers / contextText
- [x] contextText 快照测试 + "从 grants 反向生成"约束的单测（改 grants 必致 contextText 变化）
- [x] policies/ 下提供 refactor.yaml、docs-only.yaml 两个示例（后者只有 fs.read/fs.write 且路径限 docs/）

验收：示例 policy 编译产物与 SPEC 4.1/4.2 一致；contextText 中不存在任何未在 grants/denied 出现的工具名（用测试断言）。

## M3 — gateway: 执行管道（2 天）

- [x] 工具注册表 + 七步管道（SPEC 2.2），每步失败路径都有测试
- [x] 路径重写 + realpath 逃逸断言（symlink 攻击用例必须有）
- [x] callCount / revoked 内存态 + trace 重放恢复
- [x] request_exception 内建工具 + CLI approver + 测试 approver
- [x] trace JSONL 落盘，seq 单调性测试

验收：构造 20 个恶意调用剧本（篡改 token、过期、越权路径、超次、未知 caveat、symlink 逃逸等）全部被拒且各有对应 trace 事件；崩溃恢复测试通过（kill 后重启 callCount 正确）。

## M4 — workspace: 事务与 verifier 门（2 天）

- [x] begin/rewrite/commit/rollback 完整生命周期（真实 git 仓库 fixture 上测）
- [x] verifier 执行：通过 / 失败 / 超时三态
- [x] 副作用队列：事务内不执行、commit 后按序执行、失败逐条上报
- [x] commit/rollback 的 trace 事件完整

验收：故意提交破坏测试的变更 → 主分支 `git log` 与工作树均无痕迹，worktree 目录不存在；并行两个事务互不污染。

## M5 — 端到端 demo + 行为回归基线（1 天）

- [x] SPEC §5 的五个剧本全部实现为可运行 demo + vitest 集成测试
- [x] 把五个剧本的 trace 存为 fixtures/，写一个 `pnpm replay` 脚本：重放剧本并 diff trace 序列（忽略 ts/digest），作为最早的行为回归门
- [x] README 的 Quickstart 一节按 demo 重写，命令逐条可复制执行

验收：`pnpm demo:gateway` 输出五个剧本的通过报告；replay 在无改动时零 diff，在故意改一条 caveat 后能捕获到 diff。

## M6 — 加固与收尾（1 天）

- [x] 变异测试抽查：手工注释掉 verify 中任意一个检查，确认至少一个测试失败（对 6 个关键检查逐一做）→ `pnpm mutation-check`，报告见 docs/MUTATION-REPORT.md
- [x] docs/THREAT-MODEL.md：列出 Phase 1 已防/未防的攻击面（未防的诚实写明，如 gateway 进程本身被攻破）
- [ ] docs/ADR/ 补齐开发中做过的所有决定
- [ ] HANDOFF.md 汇总，标注 Phase 2（信用账本）的接入点

验收：THREAT-MODEL 中"已防"每一条都能指到对应测试文件。

---

## 里程碑之外的持续纪律

- 任何对 token 结构、trace schema、policy schema 的修改 → 先加 ADR，后改代码
- 发现 SPEC 与实现冲突 → 停下，改 SPEC（或记录为何偏离），不允许代码与 SPEC 静默分叉
- 每个 session 结束前跑一次全量 `pnpm check && pnpm test`，红的不许交接
