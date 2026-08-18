# Mandate Engineering

> 从 guardrails 到 mandates。权限是挣来的，不是配置出来的。

给 AI agent 的**授权语义层**：签名能力凭证（capability tokens with caveats）+ 事务化执行
（verify-then-commit）+ 轨迹账本。宿主无关——核心包不依赖任何 harness。

- 技术规格：[docs/SPEC.md](docs/SPEC.md)
- 实施计划：[docs/PLAN.md](docs/PLAN.md)
- 架构决策：[docs/ADR/](docs/ADR/)

## Quickstart

需要 Node >= 20 与 git。仓库用 pnpm workspaces，pnpm 由 corepack 提供：

```bash
corepack enable pnpm
pnpm install
pnpm build
```

### 跑一遍端到端剧本

```bash
pnpm demo:gateway
```

一个脚本化的假 agent（没有真实 LLM）会在临时 git 仓库上跑完五个剧本，逐条打印断言结果：

```
✓ 正常流：写入 → verifier 通过 → 合并
    · 限额内的写入被放行
    · 读回来的是自己刚写的内容（read-your-writes）
    · verifier 全绿
    · merge 成功
    · 主分支出现变更
    · git log 留下这次事务
    9 条 trace 事件

✓ 拦截流：越权路径被挡下
    · 绝对路径逃逸被拒
    · 前缀外的兄弟目录同样被拒
    · 两次拒绝都有 blocked trace
    · 被拒不消耗配额
    · 主分支无变化
    · 工作区目录已清理
    6 条 trace 事件

✓ 豁免流：申请一次性凭证
✓ 回滚流：verifier 拒绝合并
✓ 恢复流：崩溃重启后配额不丢

五个剧本全部通过。
```

五个剧本对应 [SPEC §5](docs/SPEC.md#5-端到端-demoexamplese2e-demo)，
实现在 [examples/e2e-demo/src/scenarios.ts](examples/e2e-demo/src/scenarios.ts)，
用的 policy 是 [policies/demo.yaml](policies/demo.yaml)。同一套剧本也被 vitest 当集成测试跑。

### 行为回归门：重放 trace 并 diff

```bash
pnpm replay
```

重放五个剧本，把归一化后的 trace 与 `examples/e2e-demo/fixtures/` 里的基线逐行比对：

```
✓ happy-path (match)
✓ blocked-path (match)
✓ exception-flow (match)
✓ rollback-flow (match)
✓ recovery-flow (match)

trace 基线零 diff。
```

归一化会去掉每次都变但与行为无关的字段（`ts`、`argsDigest`/`resultDigest`、
merge commit sha、耗时），并把 uuid 形式的 `jti` 按首次出现顺序换成 `jti#1`/`jti#2`——
顺序本身是行为的一部分，所以保留。细节见 [ADR-0007](docs/ADR/0007-trace-replay-baseline.md)。

改了授权语义（比如把某条 caveat 的限额从 3 调成 1），`pnpm replay` 会直接把差异打出来：

```
✗ recovery-flow (diff)
    - [5] {"event":"call","jti":"jti#2","seq":5,"taskClass":"demo","taskId":"recovery-flow","tool":"fs.write"}
    + [5] {"event":"blocked","jti":"jti#2","reason":"VERIFY_CALLS_EXHAUSTED","seq":5,"taskClass":"demo","taskId":"recovery-flow","tool":"fs.write"}
```

确认这是**有意**的行为变更之后，再更新基线：

```bash
pnpm replay -- --update
```

### 开发

```bash
pnpm test           # 全部包的测试（含覆盖率阈值）
pnpm check          # oxlint + tsc + prettier
pnpm -F @mandate/core test    # 只测单个包
```

## 仓库结构

```
packages/
  core/        @mandate/core       凭证铸造/校验/衰减、caveat 求值、trace 事件类型。零 IO
  gateway/     @mandate/gateway    七步执行管道、trace 落盘、吊销登记簿、豁免申请
  workspace/   @mandate/workspace  git worktree 事务、verifier 门、副作用队列
  compiler/    @mandate/compiler   policy YAML → 凭证参数 + 给 agent 看的中文约束说明
examples/e2e-demo/                 五个端到端剧本 + trace 重放回归
policies/                          示例 policy，同时是测试 fixture
docs/                              SPEC / PLAN / ADR / 交接记录
```

## 安全不变量

四条硬约束，任何改动都不得违反，细节见 [CLAUDE.md](CLAUDE.md)：

1. **零密钥**：真实密钥只出现在 gateway 进程；测试与 demo 一律 `TEST_` 前缀假密钥
2. **fail-closed**：校验逻辑的任何异常路径都落在"拒绝"，禁止 catch 后放行
3. **凭证单调衰减**：`attenuate` 只能加约束不能减，有 fast-check 性质测试守着
4. **verifier 独立**：不提供任何"由执行方修改 verifier"的 API，套件传入即冻结
5. **trace 只追加**：只增不改，schema 变更只允许加可选字段
