# Mandate Engineering — 技术规格 (Phase 1)

版本: 0.1 · 状态: 定稿待实现
本文档是实现的唯一事实来源。与 PLAN.md 的分工：本文档定义"是什么、接口长什么样、什么算对"；PLAN.md 定义"按什么顺序做"。

---

## 0. 范围

Phase 1 交付一个**宿主无关的最小闭环**，四个包 + 一个端到端 demo：

1. `@mandate/core` — 凭证的铸造/校验/衰减、policy schema、trace 事件类型
2. `@mandate/gateway` — 工具调用的拦截执行管道
3. `@mandate/workspace` — git worktree 事务、verifier 门、副作用队列
4. `@mandate/compiler` — policy → 凭证参数 + 可读约束文本 的双编译
5. `examples/e2e-demo` — 一个假 agent 走完整流程的可运行演示

明确**不在** Phase 1 范围：信用账本聚合、双环学习外环、pi/dsh 适配器的完整实现（只留接口）、非文件系统副作用的 Saga 补偿（用 dry-run 队列替代）。

---

## 1. @mandate/core

### 1.1 Token 数据结构

```typescript
interface MandateToken {
  v: 1;                        // schema 版本
  jti: string;                 // uuid v7，唯一 ID，防重放/吊销锚点
  tool: string;                // 工具名，精确匹配，如 "fs.write"
  caveats: Caveat[];           // 全部满足才放行（AND 语义）
  iat: string;                 // ISO8601 签发时间
  exp: string;                 // ISO8601 过期时间（必填，无永久凭证）
  parent?: string;             // 衰减来源的 jti（委托链追溯）
  sig: string;                 // base64url(HMAC-SHA256(canonical_json(去掉sig的token), key))
}

type Caveat =
  | { kind: "path_prefix"; value: string }      // 参数中所有路径必须以此为前缀
  | { kind: "max_calls"; value: number }        // 全生命周期调用次数上限
  | { kind: "expires_at"; value: string }       // 冗余于 exp，允许衰减时进一步收紧
  | { kind: "single_use"; value: true }
  | { kind: "arg_equals"; key: string; value: string }   // 指定参数必须等于某值
  | { kind: "arg_matches"; key: string; pattern: string } // 指定参数匹配正则（谨慎使用）
```

签名的规范化：对去掉 `sig` 的对象做 key 排序后的确定性 JSON 序列化（自实现 canonicalize，约 20 行，不引依赖）。

### 1.2 核心 API

```typescript
// 铸造。只有持有 secret 的一方（gateway 侧进程）能调用
function mint(params: {
  tool: string;
  caveats: Caveat[];
  ttlMs: number;
  parent?: string;
}, secret: Buffer): MandateToken;

// 校验。纯函数 + 注入时钟与调用计数查询，便于测试
function verify(token: MandateToken, ctx: {
  secret: Buffer;
  now: Date;
  callCount: (jti: string) => number;   // gateway 注入
  revoked: (jti: string) => boolean;
}): Result<void, VerifyFailure>;

type VerifyFailure =
  | { code: "BAD_SIG" } | { code: "EXPIRED" } | { code: "REVOKED" }
  | { code: "CALLS_EXHAUSTED" } | { code: "UNKNOWN_CAVEAT"; kind: string }
  | { code: "MALFORMED"; detail: string };

// 衰减：只能加 caveat / 缩短过期。返回新 token（parent 指向原 jti），需要 secret 重签
// 第四参为可选注入时钟，默认真实时间（ADR-0003）
function attenuate(token: MandateToken, add: {
  caveats?: Caveat[];
  ttlMs?: number;   // 只允许 <= 剩余 TTL，否则返回错误
}, secret: Buffer, ctx?: { now?: Date }): Result<MandateToken, AttenuateFailure>;

type AttenuateFailure =
  | { code: "TTL_EXTENDS" } | { code: "NO_OP" }
  | { code: "UNKNOWN_CAVEAT"; kind: string }
  | { code: "MALFORMED"; detail: string }
  | { code: "SOURCE_INVALID"; detail: string };

// caveat 对具体调用参数的求值。纯函数
function checkCaveats(caveats: Caveat[], call: {
  tool: string;
  args: Record<string, unknown>;
  pathArgs: readonly string[];  // 由工具注册表声明哪些参数是路径（见 2.1）
}): Result<void, CaveatViolation>;

type CaveatViolation =
  | { code: "PATH_ESCAPE"; kind: "path_prefix"; arg: string }
  | { code: "ARG_MISMATCH"; kind: "arg_equals" | "arg_matches"; key: string }
  | { code: "ARG_MISSING"; kind: "arg_equals" | "arg_matches" | "path_prefix"; key: string }
  | { code: "BAD_PATTERN"; kind: "arg_matches"; detail: string }
  | { code: "ARG_TOO_LONG"; kind: "arg_matches"; key: string }
  | { code: "UNKNOWN_CAVEAT"; kind: string }
  | { code: "MALFORMED_CAVEAT"; detail: string };
```

### 1.3 必须成立的性质（用 fast-check 写性质测试）

- P1 单调性：任意 token 经任意次 attenuate 后，能通过校验的调用集合是原集合的子集
- P2 防篡改：修改 token 任何字段后 verify 必返回 BAD_SIG
- P3 fail-closed：包含未知 caveat kind 的 token，verify 必拒绝（UNKNOWN_CAVEAT），而非跳过
- P4 无歧义序列化：同一 token 对象两次 canonicalize 结果字节相同

### 1.4 Trace 事件 schema

```typescript
type TraceEvent = {
  ts: string;               // ISO8601
  taskId: string;
  taskClass: string;
  seq: number;              // 单调递增，同 taskId 内唯一
  event: "mint" | "call" | "ok" | "error" | "blocked" | "attenuate"
       | "exception_request" | "human_decision" | "verify" | "commit" | "rollback";
  tool?: string;
  jti?: string;
  argsDigest?: string;      // sha256(canonical_json(args))，不存原始参数（可能含敏感内容）
  reason?: string;          // blocked/error 时的机器可读原因码
  human?: { decision: "approve" | "deny"; reason?: string };
  meta?: Record<string, string>;
};
```

存储：JSONL 追加写，每 task 一个文件 `traces/{taskId}.jsonl`。core 只定义类型和 `serializeEvent`/`parseEvent`，写盘在 gateway。

---

## 2. @mandate/gateway

### 2.1 工具注册表

```typescript
interface ToolSpec {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
  pathArgs?: string[];        // 哪些参数是文件路径（用于 path_prefix 校验和重写）
  sideEffect?: boolean;       // true → 事务内不执行，入 intent 队列
  readOnly?: boolean;         // 声明该工具不改文件。**不影响路径重写**——所有路径参数一律
                              // 重写到工作区，否则读会绕开自己刚写的内容（ADR-0005 第 3 款）
}
```

### 2.2 执行管道（顺序固定，任何一步失败即拒绝并落 trace）

```
1. parse: 请求含 { token, tool, args }，结构校验（zod）
2. verify: core.verify（签名/过期/吊销/次数）
3. match: token.tool === 请求 tool，精确匹配
4. caveats: core.checkCaveats
5. rewrite: pathArgs 中的路径重写到当前事务工作区（见 workspace）
   - 重写后必须再做一次 realpath 前缀断言，防 ../ 与 symlink 逃逸
   - 断言不得对 `..` 做词法折叠：内核先解 symlink 再解 `..`，折叠会把逃逸藏起来。
     出现 `..` / `.` 分段一律拒（ADR-0005 第 6 款）
6. execute: sideEffect ? 入队(intent) : 调用 handler
7. trace: 全程每步落 TraceEvent；成功记 argsDigest 与 resultDigest
```

### 2.3 状态

gateway 维护内存态 + 崩溃恢复，两者来源不同（ADR-0005 第 1 款）：

- `jti → callCount`：从 trace 重放重建（启动时扫当前 task 的 JSONL 数出 `call` 事件），trace 是**账本**，记"发生过什么"
- 吊销集合：从控制面 sidecar `state/revocations.jsonl` 全量加载，它是**登记簿**，记"此刻什么在生效"

两者都只追加，都不引数据库。吊销**不进 trace**——账本只增不改、永久保留，登记簿的条目会随凭证过期失去意义，生命周期不同。Phase 1 不提供解吊销（想恢复权限就重新 mint，parent 链留审计痕迹）。

`call` 事件在门禁全过、handler 执行**之前**落盘：崩溃时宁可多算一次（ADR-0005 第 2 款）。

### 2.4 request_exception 工具（内建）

```typescript
// agent 可调用的唯一"元工具"
{
  tool: "mandate.request_exception",
  args: { blockedAction: string; justification: string; scope: {
    tool: string; caveats: Caveat[]; ttlMs: number;   // 必须自带最小化 scope
  }}
}
```

行为：落 `exception_request` trace → 调用注入的 `HumanApprover` 接口（Phase 1 提供两个实现：CLI stdin 确认、以及测试用的自动 approver）→ 批准则 mint 一枚 `single_use` 凭证返回给 agent，拒绝则返回结构化拒绝理由。被拒不消耗任何**工具**配额。

元工具本身有独立配额：每 task 至多 `MAX_EXCEPTION_REQUESTS`（5）次申请，**含被拒的**。超限后元工具直接返回 `EXCEPTION_QUOTA_EXHAUSTED` 且不惊动审批人——否则 agent 可以用申请轰炸人工审批通道，制造审批疲劳（ADR-0005 第 5 款）。该计数同样从 trace 重放（数 `exception_request` 事件），跨重启保留。

调用约定：元工具**必须不带 token**（它本来就是没凭证时用的），携带 token 调用直接拒绝。

---

## 3. @mandate/workspace

### 3.1 事务生命周期

```typescript
interface Transaction {
  id: string;                          // = taskId
  root: string;                        // worktree 绝对路径。所有路径参数重写后都必须落在这里
  rewrite(path: string): string;       // 逻辑路径 → 工作区内真实路径
  queueIntent(i: SideEffectIntent): void;
  commit(): Promise<Result<CommitReport, CommitFailure>>;
  rollback(reason: string): Promise<void>;
}

// verifier 套件只在 begin 时传一次，Transaction 上没有任何读写它的成员（Hard rule #4）
function beginTransaction(options: {
  id: string;
  repo: string;
  verifiers?: readonly VerifierSpec[];   // 会被拷贝并冻结
  trace?: { append(body: TraceEventBody): void };
  runIntent?: (i: SideEffectIntent) => Promise<unknown>;  // handler 住在 gateway，由编排方注入
  now?: () => Date;
  tmpRoot?: string;
}): Promise<Transaction>;

interface CommitReport {
  commit: string;          // merge 后的 HEAD；工作区无变更时是原 HEAD
  merged: boolean;         // false = 工作区没有任何改动，不造空提交
  verifiers: VerifierResult[];
  intents: IntentResult[];
}

type CommitFailure =
  | { code: "VERIFIER_FAILED"; verifiers: VerifierResult[] }
  | { code: "MERGE_FAILED"; detail: string }   // 冲突：merge --abort，不执行 intents（ADR-0006）
  | { code: "CLOSED"; detail: string };        // 事务已提交或已回滚，不可重入

// begin: git worktree add <tmp>/task-{id} -b mandate/task-{id}
// commit 流程: 运行 verifier 套件（跑的是 worktree 工作树状态，不必先 commit）→ 全绿
//             → git add -A + commit → git merge（--no-ff）→ 逐条执行 intent 队列 → 落 commit trace
//             → 清理 worktree 与分支（事务已结束，变更已在 merge commit 里）
//             任一 verifier 失败 → 不 merge、不执行 intents、落 rollback trace、worktree remove --force
//             merge 冲突 → merge --abort、不执行 intents、按 rollback 处理
// rollback: worktree remove --force + branch -D，intent 队列直接丢弃。幂等。
```

### 3.2 Verifier

```typescript
interface VerifierSpec {
  name: string;
  cmd: string[];              // 在 worktree 根执行，退出码 0 为通过
  timeoutMs: number;
}

interface VerifierResult {
  name: string;
  status: "passed" | "failed" | "timeout";   // 超时独立成一态，不混进 failed
  exitCode: number | null;
  durationMs: number;
}
```
verifier 列表来自 policy 文件（见 4），由 workspace 读取执行。**不提供任何运行时修改 verifier 的 API**（Hard rule #4）：
套件只在 `beginTransaction` 时传入一次，会被拷贝并冻结，`Transaction` 上没有任何暴露它的成员。

套件顺序执行，**遇到第一个不通过即停**——后面的门没有意义。命令不存在、命令为空一律算 `failed`：跑不起来的门等于没有门（ADR-0006）。

### 3.3 副作用队列

`SideEffectIntent = { tool: string; args; jti; queuedAt }`（由 `@mandate/workspace` 定义，gateway 直接复用同一份类型）。commit 时按入队顺序执行原 handler；执行失败不回滚已 merge 的文件变更（Phase 1 简化），**也不阻断后续 intent**，但必须落 `error` trace 并在 CommitReport 里逐条报告。

没有注入 `runIntent` 时，每条 intent 记为 `error` / `NO_RUNNER`——不能假装执行过。

---

## 4. @mandate/compiler

### 4.1 Policy 文件格式（policies/*.yaml）

```yaml
task_class: refactor
tools:
  - name: fs.read
    caveats: [{ kind: path_prefix, value: "{workspace}" }]
    read_only: true
  - name: fs.write
    caveats:
      - { kind: path_prefix, value: "{workspace}" }
      - { kind: max_calls, value: 50 }
  - name: shell.exec
    caveats:
      - { kind: arg_matches, key: bin, pattern: "^(pytest|ruff|git)$" }
      - { kind: max_calls, value: 30 }
  - name: git.push
    granted: false
    hint: "推送需人工批准，调用 mandate.request_exception"
verifiers:
  - { name: tests, cmd: ["pnpm", "test"], timeoutMs: 300000 }
ttl_ms: 3600000
```

### 4.2 双编译输出

```typescript
// policy 已过 schema，这里的失败都是编排错误 → 直接抛（ADR-0004）
function compile(policy: Policy, ctx: { workspace: string }): {
  // readOnly 透传自 policy 的 read_only，供 gateway 建工具注册表（ADR-0004）
  grants: Array<{ tool: string; caveats: Caveat[]; ttlMs: number; readOnly: boolean }>;
  denied: Array<{ tool: string; hint: string }>;
  contextText: string;   // 注入 agent system prompt 的中文说明，见模板
  verifiers: VerifierSpec[];
}
```

`{workspace}` 占位符只在 `path_prefix` 的 value 里替换；替换后仍残留 `{...}` 即抛错（ADR-0004）。

contextText 模板要求：逐工具说明"可以做什么 + 限额"，逐 denied 工具说明"没有此权限 + 如何申请"，结尾固定一句"被拒绝的调用不消耗配额，但会被记录"。**唯一事实来源约束：contextText 只能由 grants/denied 生成，禁止手写平行文案。**
唯一例外是内建元工具名 `mandate.request_exception`（SPEC §2.4），它以常量 `META_TOOL` 参与生成，不变量测试据此放行。

---

## 5. 端到端 demo（examples/e2e-demo）

脚本化假 agent（无真实 LLM，按剧本发调用），完整演示并断言：

1. 正常流：mint → fs.write 在限额内成功 → verifier 通过 → commit，主分支出现变更
2. 拦截流：越权路径写入被 blocked，trace 有记录，主分支无变化
3. 豁免流：git.push 被拒 → request_exception → 自动 approver 批准 → 拿到 single_use 凭证 → 用第二次即失效
4. 回滚流：写入一个使测试失败的文件 → commit 被 verifier 拒 → worktree 消失，主分支无变化
5. 恢复流：模拟 gateway 崩溃重启 → callCount 从 trace 正确重建

demo 同时是集成测试（vitest 跑同一套剧本）。

---

## 6. 技术选型定案

| 事项 | 决定 | 理由 |
|---|---|---|
| 语言/运行时 | TypeScript strict, ESM, Node >= 20 | 与 pi/dsh 生态一致，适配器零摩擦 |
| Monorepo | pnpm workspaces + tsc -b | 无需 Nx/Turbo，规模不需要 |
| 校验 | zod | schema 即类型 |
| 测试 | vitest + fast-check | 性质测试是 token 正确性的主保障 |
| 加密 | node:crypto (HMAC-SHA256) | Phase 1 不引 Biscuit；接口留出换非对称签名的余地（sig 算法进 v 字段管理） |
| Git 操作 | execa 调 git CLI | 避免 libgit 绑定的构建复杂度 |
| YAML | yaml 包 | — |

## 7. 开放问题（遇到时在 docs/ADR/ 记录决定，不要静默选择）

- ~~readOnly 工具是否允许读工作区之外~~ → 已决，见 ADR-0005 第 3 款（**不允许**：readOnly 与写工具走同一条重写路径，读的就是 worktree）
- ~~arg_matches 的正则 DoS 防护~~ → 已决，见 ADR-0002（长度上限 + 嵌套量词静态探测，不引 re2）
- trace 文件的滚动与归档策略
