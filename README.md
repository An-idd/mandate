# Mandate Engineering（委任工程）

> **From guardrails to mandates.**
> 权限是挣来的，不是配置出来的。把制度智慧编译成代码。

---

## 这是什么

Mandate Engineering 是一门为 AI agent 设计**权限流转、事务执行与规则演化机制**的工程学科。它回答一个正在变得紧迫的问题：

> 当 agent 的能力足以造成真实后果时，我们如何**放心地委托**，而不只是**焦虑地看管**？

现有的答案——静态白名单、prompt 里的行为规劝、事后审计——共享同一个缺陷：它们是**静态围栏**。围栏不会因为 agent 值得信任而放宽，不会因为 agent 出错而收紧，更不会自己变得更聪明。

核心主张是：agent 与系统之间的关系，应该建模为人类制度中最成熟的授权形态——**委任状（mandate）**。一份 mandate 天然包含四个要素，而这四个要素恰好对应四套可实现的机制：

| Mandate 的制度要素 | 机器实现 | 现状 |
|---|---|---|
| 授权范围（scope） | 带约束的能力凭证（capability tokens with caveats） | ✅ 已实现 |
| 期限与可撤销性 | TTL、单次使用、即时吊销 | ✅ 已实现 |
| 问责义务 | 全轨迹留痕（trace ledger）+ 事务化执行 | ✅ 已实现 |
| 基于表现的续期或收回 | 信用账本驱动的动态权限（earned mandate） | ⬜ Phase 2 |

以及第五个要素，人类宪政制度贡献的最深一课：**修改规则的规则必须比规则本身更难修改**——这对应受治理的规则演化层（constitutional layer，⬜ Phase 3）。

---

## 三条公理

**1. 权限是挣来的，不是配置的。**
静态权限配置假设信任是常量。但信任从来是变量：agent 在低风险任务上积累可验证的战绩，权限边界应随之扩展；出现异常，边界应自动收缩。权限的正确形态是一条随证据移动的曲线，不是一张写死的表。

**2. 错误不落地，而非事后补救。**
所有副作用在事务工作区内发生，通过独立验证门后原子性提交，否则整体消失。系统的默认状态是"什么都没发生"，而不是"改了一半的烂摊子"。回滚不是灾难恢复手段，是日常执行语义。

**3. 规则本身受治理地演化。**
约束不是刻在石头上的。agent 的执行轨迹持续暴露规则的缺陷（误拦、漏拦、高频例外），这些证据应该反哺规则——但必须通过一条**比日常执行更慢、有独立审批、可回滚**的通道。让 agent 实时改自己的约束是灾难；让它以天为周期、经人类批准地提案演化，是飞轮。

---

## 现在能跑什么

Phase 1 的最小闭环**已经可以跑**：378 个测试，四个核心包分支覆盖率 100%，一个不用真实 LLM 的假 agent 走完五个端到端剧本。

需要 Node >= 20 与 git：

```bash
corepack enable pnpm
pnpm install
pnpm build
pnpm demo:gateway
```

```
Mandate Engineering — 端到端剧本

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

五个剧本对应 [SPEC §5](docs/SPEC.md)，实现在
[examples/e2e-demo/src/scenarios.ts](examples/e2e-demo/src/scenarios.ts)，
用的 policy 是 [policies/demo.yaml](policies/demo.yaml)。
同一份剧本对象被消费两次——demo 打印它、vitest 断言它，所以"demo 过了但测试没测到"不可能发生。

### 行为回归门

```bash
pnpm replay
```

重放五个剧本，把归一化后的 trace 与 `examples/e2e-demo/fixtures/` 的基线逐行比对：

```
✓ happy-path (match)
✓ blocked-path (match)
✓ exception-flow (match)
✓ rollback-flow (match)
✓ recovery-flow (match)

trace 基线零 diff。
```

归一化会去掉每次都变但与行为无关的字段（`ts`、参数/结果摘要、merge commit sha、耗时），
并把 uuid 形式的 `jti` 按首次出现顺序换成 `jti#1`/`jti#2`——顺序本身是授权语义的一部分，所以保留。
细节见 [ADR-0007](docs/ADR/0007-trace-replay-baseline.md)。

改了授权语义（比如把某条 caveat 的限额从 3 调成 1），diff 会直接把行为变化打出来：

```
✗ recovery-flow (diff)
    - [5] {"event":"call","jti":"jti#2","seq":5,...,"tool":"fs.write"}
    + [5] {"event":"blocked","jti":"jti#2","reason":"VERIFY_CALLS_EXHAUSTED",...}
```

确认这是**有意**的行为变更之后，再更新基线：`pnpm replay -- --update`。

> ⚠️ 这道门的边界要说清楚：它是**行为基线**，不是安全预言机。
> 实测把签名校验整个删掉，replay 依然零 diff——因为五个剧本里没有一条发送伪造凭证。
> 守签名的是单测与恶意剧本，不是 replay。见 [MUTATION-REPORT §2](docs/MUTATION-REPORT.md)。

### 其它命令

```bash
pnpm test              # 全部包（含 100% 覆盖率阈值）
pnpm check             # oxlint + tsc + prettier
pnpm mutation-check    # 逐一删除 verify 的关键检查，确认每次都有测试变红
pnpm -F @mandate/core test
```

---

## 核心词汇表

| 术语 | 定义 | 现状 |
|---|---|---|
| **Mandate** | 一份完整的委任状：能力凭证 + 约束条款 + 注入 agent 上下文的可读说明。三者从同一份 policy 源文件编译，保证机器执行与 agent 认知永不分裂 | ✅ [`compile()`](packages/compiler/src/compile.ts) |
| **Mint / Revoke** | 凭证的签发与收回。凭证是短命的、范围极窄的、只能衰减不能扩权的 | ✅ [`mint`/`attenuate`](packages/core/src/token.ts)、[吊销登记簿](packages/gateway/src/revocations.ts) |
| **Caveat** | 凭证上的约束条款：路径前缀、调用次数、过期时间、参数值断言。校验发生在网关侧，是密码学问题而非模型自觉问题 | ✅ 六种 kind，[`checkCaveats`](packages/core/src/caveats.ts) |
| **Mandate Ledger** | 授权账本：全量轨迹（调用、拦截、人工裁决、回滚）+ 按 (agent, 工具, 任务类型) 维度聚合的信用分 | 🟡 轨迹已实现，信用分聚合是 Phase 2 |
| **Earned Mandate** | 由信用分驱动的动态放权：score 高于阈值自主执行，中间地带事后抽检，低于阈值逐次人工确认。信用会随时间衰减，防止吃老本 | ⬜ Phase 2 |
| **Transaction Workspace** | 事务工作区：git worktree 内执行，verifier 通过则 merge，失败则丢弃。外部副作用默认入队，事务提交时批量真实执行 | ✅ [`beginTransaction`](packages/workspace/src/transaction.ts) |
| **Verifier** | 独立验证门。铁律：verifier 的定义属于 policy 仓库，执行 agent 的凭证永远不包含对 verifier 配置的写权限——不允许自己批改自己的作业 | ✅ 传入即深拷贝冻结，Transaction 上无相关成员 |
| **Exception Channel** | 结构化异议通道：agent 被拦截时可提交带理由的豁免请求，人类批准的产物是一枚**一次性窄凭证**而非布尔开关，保证豁免不扩散为常态 | ✅ [`mandate.request_exception`](packages/gateway/src/gateway.ts)，含防审批疲劳的配额闸门 |
| **Constitutional Layer** | 宪法层：policy 仓库中的核心规则目录，受更严格的合并保护（多人 review + 冷静期）。"修宪比立法难"的字面实现 | ⬜ Phase 3 |
| **Mandate Loop** | 完整飞轮：委托 → 执行 → 留痕 → 问责 → 调整授权 → 演化规则 → 更好的委托 | 🟡 前四段已闭合 |

---

## 架构

```
                 ┌──────────────────────────────────────┐
                 │         Policy Repo (GitOps)          │
                 │  policies/routine/  ← 单人可合并       │ ⬜
                 │  policies/core/     ← 双人+冷静期      │ ⬜◄── 外环：轨迹分析器 ⬜
                 │  verifiers/         ← agent 无写权限   │ ✅     每日提案 PR
                 └───────────┬──────────────────────────┘
                             │ 编译（单一事实来源）        ✅ @mandate/compiler
              ┌──────────────┴──────────────┐
              ▼                             ▼
     能力凭证（机器可执行）          可读约束说明（注入上下文）
              │                             │
┌─────────────▼─────────────────────────────▼─────────────┐
│                     Orchestrator                         │ 🟡 demo 里是脚本
│        领任务 → 查信用账本 → 铸造 mandate → 启动 agent      │    查信用账本 ⬜
└─────────────────────────┬───────────────────────────────┘
                          │
┌─────────────────────────▼───────────────────────────────┐
│                    Agent (LLM Loop)                      │ 🟡 demo 用假 agent
│   知道自己持有什么、缺什么、如何申请豁免（exception channel）  │
└─────────────────────────┬───────────────────────────────┘
                          │ 每次调用携带凭证
┌─────────────────────────▼───────────────────────────────┐
│                       Gateway                            │ ✅ @mandate/gateway
│   验签 → caveat 参数级校验 → 路径重写 + realpath 逃逸断言   │
│   唯一持有真实密钥的组件；agent 环境零密钥（有测试守着）      │
└──────┬──────────────────────────────────┬───────────────┘
       │                                  │
┌──────▼───────────┐              ┌───────▼───────────────┐
│ Transaction      │ ✅           │  Mandate Ledger        │ 🟡
│ Workspace        │              │  JSONL trace ✅        │
│ (git worktree)   │              │  信用分聚合 ⬜          │
└──────┬───────────┘              └───────┬───────────────┘
       │ 任务结束                          │
┌──────▼───────────┐              ┌───────▼───────────────┐
│    Verifier      │ ✅           │  Replay Regression     │ ✅
│ 通过→merge+提交    │              │  历史轨迹作为回归门      │
│ 副作用队列         │              │  pnpm replay           │
│ 失败→整体消失      │              └───────────────────────┘
└──────────────────┘
```

图例：✅ Phase 1 已实现 · 🟡 部分实现 · ⬜ 未开始

### 包结构

```
packages/
  core/        @mandate/core       凭证铸造/校验/衰减、caveat 求值、trace 类型。零 IO，仅依赖 zod
  gateway/     @mandate/gateway    七步执行管道、trace 落盘、吊销登记簿、豁免申请
  workspace/   @mandate/workspace  git worktree 事务、verifier 门、副作用队列
  compiler/    @mandate/compiler   policy YAML → 凭证参数 + 给 agent 看的中文约束说明
examples/e2e-demo/                 五个端到端剧本 + trace 重放回归
policies/                          示例 policy，同时是测试 fixture
docs/                              SPEC / PLAN / ADR / 威胁模型 / 变异报告 / 交接记录
```

依赖表：`core → zod`，`compiler → core + yaml + zod`，`workspace → core + execa`，
`gateway → core + workspace + zod`。**没有策略引擎、没有 ORM、没有框架**——
加密用 `node:crypto`，git 用 `execa` 调 CLI。

---

## 与现有工作的关系

这个领域并不空旷——恰恰相反，每个单点机制都已有先行者。差异化不在任何单点，而在**把它们接成一个有制度语义的闭环**。

| 层 | 现有代表 | 它们覆盖了什么 | 缺什么 |
|---|---|---|---|
| 策略网关 | ToolHive、IBM ContextForge、AgentGateway、AWS AgentCore + Cedar | 请求拦截、Cedar/OPA 策略求值、RBAC | 权限是静态配置的，与执行结果无反馈回路 |
| 能力安全（学术） | CaMeL (DeepMind)、Progent、FIDES、RTBAS | 可证明的注入防御、参数级权限、信息流控制 | 研究原型，缺生产化的凭证生命周期与治理 |
| 框架默认层 | LangChain/LangGraph、LlamaIndex | 能力门控（capability gating） | ScopeGate 审计指出：无一提供默认 fail-closed 的参数值级授权——工具暴露被混同于授权 |
| 沙箱/事务 | container-use (Dagger)、agent-worktree、Codex/Claude Code 内置沙箱 | 隔离执行、worktree 并行、pre-merge 钩子 | 只管文件系统，不管授权；无外部副作用的事务语义 |
| 轨迹与回归 | AgenTracer、DFAH、各家 replay-as-CI 实践 | 失败归因、确定性测量、回归门 | 轨迹只用于测试，未反哺权限与规则 |
| 动态信任 | *Earned Authority under a Fixed Ceiling* | 提出了权限随战绩演化的形式化框架 | **无生产级开源实现** ← 本项目主攻点之一 |
| 规则自演化 | prime-agent 的 `/refine` | 轨迹驱动的 harness 微调 + 不可变核心 + 快照回滚 | 无 GitOps 治理、无人类审批闭环、无宪法层 ← 主攻点之二 |

一句话定位：**沙箱项目管不了授权，授权项目管不了演化，没有人把"凭证 → 事务 → 轨迹 → 信用 → 规则演化"串成飞轮。这就是本项目要占的地。**

---

## 路线图

### Phase 1 — 最小闭环 ✅ 已完成（M6 收尾中）

- [x] **Gateway**：七步执行管道（parse → verify → match → caveats → rewrite → execute → trace），21 个独立拒绝原因码
- [x] **凭证**：HMAC-SHA256 签名 JSON，jti 防重放 + TTL + 限次 + 单调衰减；agent 环境零密钥（有自动化测试守着）
- [x] **事务**：git worktree + `merge --no-ff`，verifier 全绿才合并，失败整体消失
- [x] **副作用队列**：`sideEffect` 工具在事务内只入队，merge 成功后按序执行，失败逐条上报
- [x] **Context Compiler**：policy YAML → 凭证参数 + 可读说明双编译，唯一事实来源（有不变量测试守着）
- [x] **Exception Channel**：豁免请求 → 人工裁决 → 一次性窄凭证，含防审批疲劳的配额闸门
- [x] **Trace schema 定稿**：只追加、只增可选字段，Phase 2 的全部原料已就位
- [x] **额外做的**：吊销登记簿（持久化 + fsync + 沿委托链级联）、崩溃恢复、Replay Regression（原计划在 Phase 2）
- [ ] M6 收尾：ADR 补齐、交接汇总

**与最初计划的两处偏离，都是有意的：**

1. **没有引入 Cedar**。原计划"包一层 Cedar 做策略求值"，实际自研了 caveat 求值（六种 kind，约 200 行，
   fast-check 性质测试守着单调性与 fail-closed）。理由：Phase 1 的授权语义是"参数级断言"而非"主体-资源-动作"，
   Cedar 的表达力用不上，却要背一个策略引擎的依赖与学习成本。等 Phase 2 的信用分档位真的需要多维策略时再评估。
2. **没有复用 container-use / agent-worktree**，直接用 `execa` 调 `git worktree`。
   理由：需要的只是"隔离 + 可丢弃"，而这两个项目还捆绑了容器编排与各自的执行模型，接进来的耦合大于省下的代码。

### Phase 2 — 让权限活起来（原创部分）

- [ ] **Mandate Ledger**：对 trace 的聚合器，(agent, 工具, 任务类型) 三元组信用分 + 时间衰减
- [ ] **Earned Mandate**：信用分 → 权限档位的策略函数，含防 Goodhart 设计（score 只采信可独立验证的结果）
- [x] ~~Replay Regression~~ → 已在 Phase 1 提前完成（`pnpm replay`）
- [ ] 非对称签名：让校验方不必持有铸造密钥（当前 HMAC 对称是 [威胁模型 §2.1](docs/THREAT-MODEL.md) 的根因）

### Phase 3 — 让规则活起来（原创部分）

- [ ] **外环分析器**：每日扫描轨迹，识别高频拦截与高频人工否决，生成结构化 policy 提案 PR
- [ ] **Constitutional Layer**：CODEOWNERS + 分支保护实现分层治理，core 目录双人 review + 48h 冷静期
- [ ] **例外转正机制**：高频批准的豁免自动生成"给该任务类正式加权"的提案——让例外要么消失、要么转正，不许堆积

---

## 安全不变量

五条硬约束，任何改动都不得违反（细节见 [CLAUDE.md](CLAUDE.md)）：

1. **零密钥**：真实密钥只出现在 gateway 进程；测试与 demo 一律 `TEST_` 前缀假密钥
   → [hard-rules.test.ts](examples/e2e-demo/src/hard-rules.test.ts) 自动扫描守着
2. **fail-closed**：校验逻辑的任何异常路径都落在"拒绝"，禁止 catch 后放行
3. **凭证单调衰减**：`attenuate` 只能加约束不能减 → fast-check 性质测试 P1，每次 1000 例
4. **verifier 独立**：不提供任何"由执行方修改 verifier"的 API，套件传入即深拷贝冻结
5. **trace 只追加**：只增不改，schema 变更只允许加可选字段

### 这些防御本身有人守吗？

有。[`pnpm mutation-check`](scripts/mutation-check.mjs) 逐一把 `verify` 的六个关键检查改成永不触发，
确认每次都至少有一个测试变红——**绿的变异就是一个没人守着的安全检查**。
七条变异全部被杀死，报告见 [MUTATION-REPORT.md](docs/MUTATION-REPORT.md)。

### 没防住什么

[THREAT-MODEL.md](docs/THREAT-MODEL.md) 把已防的攻击逐条链接到测试文件，
也诚实列出八条未防的，包括：

- **gateway 进程本身被攻破 = 全盘失守**。它持有 HMAC 密钥，能铸造任意凭证。
  这是对称签名的固有限制，**Phase 1 内无解**，不假装有。
- **trace 不 fsync**：掉电会丢最后几条 call，配额算少（偏松）。吊销则是 fsync 的——
  频次与后果的不对称决定了这个取舍。
- **check-to-use 的 TOCTOU**、**ReDoS 防护是启发式**、**policy 作者等同于有 shell 权限**……

---

## 设计纪律（血泪预置）

**约束粒度**：每个工具最多三条 caveat。不够用时先问"这个工具接口是不是太裸了"——与其限制 `shell.exec`，不如提供 `run_tests`。塑造优于禁止。

**验证独立**：verifier 由独立于执行 agent 的通道维护。同一事务里自己写测试自己过，事务门就是自欺。

**例外不放水**：审批疲劳的正确泄压阀不是自动批准，而是把高频例外沉淀为正式的 policy 修改。
（Phase 1 的临时手段是配额闸门：每 task 至多 5 次豁免申请，超限不惊动审批人——
挡住的不只是发凭证，更是打扰人。）

**Goodhart 是第一敌人**：信用分的构成必须以可独立验证的结果为主（测试通过、无回滚、无人工否决），否则 agent 会学会优化表面指标。

**prompt 是 UX，不是授权**：约束说明注入上下文是为了让 agent 少撞墙、会申请，不是安全边界。安全边界只存在于 Gateway 的密码学校验里。

**安全阈值不做成配置**：豁免配额、ReDoS 长度上限这类数字一律硬编码常量。
可配置就意味着可被放宽，而真正会去调它的人，恰恰是被它挡住的那个人（[ADR-0005 纪律条](docs/ADR/0005-gateway-pipeline.md)）。

**机制在场但语义撒谎，比机制缺席更危险**：一个重启后失效的 `revoke()`、一个跳过重写导致读到旧内容的 `readOnly`、
一个静默跳过的副作用队列——它们都会让人**信任**一个并不成立的保证。这条判据在开发中已经三次改变了设计决定。

---

## 文档

| 文档 | 内容 |
|---|---|
| [docs/SPEC.md](docs/SPEC.md) | 技术规格，实现的唯一事实来源 |
| [docs/PLAN.md](docs/PLAN.md) | 里程碑与验收标准 |
| [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) | 已防 / 未防的攻击面 |
| [docs/MUTATION-REPORT.md](docs/MUTATION-REPORT.md) | 变异测试抽查结果 |
| [docs/ADR/](docs/ADR/) | 七份架构决策记录，每一条都写了"为什么不选另一条路" |
| [docs/HANDOFF.md](docs/HANDOFF.md) | 逐里程碑的交接记录：做了什么、踩了什么坑 |

---

## 必读文献

- **CaMeL** — *Defeating Prompt Injections by Design* (DeepMind)。能力安全思想的天花板，双 LLM + 值级 capability + 自定义解释器
- **Progent** — *Programmable Privilege Control for LLM Agents*。参数级权限的直接先驱
- **ScopeGate** — *Capability Gates Are Not Authorization*。对主流框架的审计，解释了为什么默认层不可信
- **Earned Authority under a Fixed Ceiling**。动态信任的形式化框架，Phase 2 的理论参照
- **prime-agent `/refine`** (PrimeIntellect)。规则自演化的最小可行形态，Phase 3 的工程参照
- **Saltzer & Schroeder**, *The Protection of Information in Computer Systems* (1975)。一切能力安全的源头，五十年后依然句句在射程内

---

## 命名由来

Harness 的隐喻是马具——驯服一个危险物。Mandate 的隐喻是委任状——授权一个行动者。

随着 agent 能力增长，行业的核心问题必然从"怎么拦住它"转向"怎么放心地委托它"。这个名字押注在叙事的终点。

人类社会用几千年迭代出了委任的完整语法：范围、期限、问责、基于表现的续期、以及修改规则的更高门槛。Mandate Engineering 做的事情只有一件——**把这套语法编译成代码**。

---

## Status

**Phase 1 最小闭环已完成并可运行**（M6 收尾中），Phase 2 未开始。

Issues 与 PR 欢迎，尤其欢迎：Goodhart-resistant 信用函数设计、非对称签名的凭证格式方案、
以及任何"我在生产里被 agent 坑过"的案例——它们是最好的 policy 测试集。

## License

MIT
