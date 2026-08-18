# 交接记录

## M0 — 脚手架（2026-08-18）

### 本次做了什么

pnpm workspace + 五个包骨架（core / compiler / workspace / gateway / example-e2e），tsc -b 项目引用链打通，
vitest / oxlint / prettier 就位，GitHub Actions CI（install → check → test）。
每包一个冒烟测试（导出 `PACKAGE_NAME` 并断言），确认 5 个包都被测试基建扫到。

验收状态：干净 clone 后 `pnpm install --frozen-lockfile && pnpm check && pnpm test` 一次通过（已实测，5 个测试文件全绿）。

### 关键决定与坑

- **pnpm 用 corepack 起**：本机原先没装 pnpm。根 `package.json` 钉了 `packageManager: pnpm@11.22.0`，
  新环境只需 `corepack enable pnpm`。
- **pnpm 11 的构建脚本白名单叫 `allowBuilds`**（在 `pnpm-workspace.yaml` 里，值是 map 不是数组），
  不是 pnpm 10 的 `onlyBuiltDependencies`。vitest 依赖 esbuild 的 postinstall，漏了这条测试跑不起来。
  改完要 `rm -rf node_modules` 重装才生效。
- **oxlint 干净时零输出，且默认 warning 不改退出码**。所以 `check` 用的是 `oxlint --deny-warnings`，
  否则 lint 问题会静默通过 CI。
- **`pnpm test` 先跑 `tsc -b`**：跨包 import 走 NodeNext 解析到 `dist/`，不先构建，M3 之后的跨包测试会挂。
  单包调试仍可直接 `pnpm -F @mandate/core test`（core 无依赖）。
- **prettier 忽略 `*.md`**：避免 SPEC/PLAN 这类事实来源文档被重排产生噪声 diff。代码用 `singleQuote`。
- 运行时依赖（zod / yaml / execa / fast-check）**没有预装**，等各自 milestone 再加。

### 下一步（M1）

在 `packages/core/src/` 实现 canonicalize / mint / verify / attenuate / checkCaveats + TraceEvent 类型。
先加 `zod`、`fast-check` 两个依赖。注意 PLAN 的验收要求 token/caveat 相关文件**分支覆盖 100%**，
`@vitest/coverage-v8` 已装好，跑 `pnpm -F @mandate/core exec vitest run --coverage` 即可出报告
（覆盖率阈值还没配，M1 里在 core 加一个 vitest.config.ts 设 thresholds）。

---

## M1 — core: token 铸造/校验/衰减（2026-08-18）

### 本次做了什么

严格 TDD：先写 121 条全红的测试和只有类型 + `throw new Error('not implemented')` 的桩，
确认清单后再实现。最终 `packages/core` 157 个测试全绿，
`canonicalize / caveats / token / trace / types` 五个文件语句·分支·函数·行覆盖率全 100%
（阈值已写进 `packages/core/vitest.config.ts`，`pnpm -F @mandate/core test` 自带 `--coverage`，
掉到 100% 以下 CI 直接红）。性质测试 P1–P4 共 9 条，每条 `numRuns: 1000`。

源文件：`canonicalize.ts`（确定性 JSON）、`caveats.ts`（`parseCaveat` + `checkCaveats`）、
`token.ts`（`uuidv7` / `sign` / `mint` / `verify` / `attenuate`）、`trace.ts`（zod schema +
`serializeEvent` / `parseEvent`）、`types.ts`（纯类型 + `ok`/`err`）。
`testkit.ts` 里的 `forge()` 用独立复算的 HMAC 伪造"签名合法但内容非法"的凭证——
故意不复用实现的 `sign()`，这样签名算法本身也有一份独立对照。

### 关键决定（都进了 ADR，不要靠读代码复原）

- **ADR-0002**：`arg_matches` 的 ReDoS 防护。不引 re2，改用 pattern ≤ 256 字符 +
  嵌套量词静态探测（`(a+)+` 这类直接拒）+ 待匹配值 ≤ 4096 字符。
  探测是正则启发式，代码里有 `ponytail:` 注释标了升级路径。
- **ADR-0003**：core API 的 10 条语义细节（过期边界取严、verify 检查顺序、
  mint 抛错不返回 Result、path_prefix 纯字符串比较、失败码集合、uuid v7 自实现等）。
- **SPEC 已同步**：`attenuate` 加了可选第四参 `{ now?: Date }`（注入时钟，默认真实时间），
  `CaveatViolation` / `AttenuateFailure` 两个类型补进 §1.2，§7 的正则 DoS 开放问题标记为已决。
  没有让代码与 SPEC 静默分叉。

### 坑

- **`attenuate` 必须能注入时钟**。最初按 SPEC 三参签名写，测试里 token 铸造在
  `2026-01-01`，真实时钟已经是 8 月，`verify` 直接判过期 → 全部 `SOURCE_INVALID`。
  加可选第四参解决，测试一律显式传 `{ now: NOW }`。
- **`NaN` 进不了 token**。原本给 `max_calls` 写了 `Number.NaN` 的非法值用例，
  但 `canonicalize` 遇非有限数就抛，JSON 也表示不了——这个分支在线上不可达，已从用例里删掉并注明。
- **fast-check v4 删了 `hexaString`**，`base64String` 还要求长度是 4 的倍数。
- **v8 覆盖率会把 `?? ` 和 `|| ` 的短路当分支**。补最后几条测试时顺带补出了几个真正的
  fail-closed 用例（`callCount` 返回负数、`ctx.now` 是 Invalid Date、args 上挂恶意 getter）。
- **prettier 默认 printWidth 80** 把实现挤得很碎，已改成 100。

### 下一步（M2）

`packages/compiler`：policy YAML 的 zod schema + `compile()`。
`yaml` 包还没装。`zod` 已在 core（可直接复用 `Caveat` 类型做 policy 里 caveat 的校验，
别再写一份平行定义）。注意验收里那条"contextText 中不存在任何未在 grants/denied 出现的工具名"
要用测试断言，不是靠人看。

---

## M2 — compiler: policy 双编译（2026-08-18）

### 本次做了什么

`packages/compiler` 41 个测试全绿，`policy.ts` / `compile.ts` 覆盖率全 100%
（阈值同 core，写在 `packages/compiler/vitest.config.ts`）。
`policies/` 下有 `refactor.yaml`（SPEC §4.1 的例子，逐字对齐）和 `docs-only.yaml`
（只有 fs.read/fs.write，路径限死 `{workspace}/docs`，shell.exec 明确 denied）。

- `policy.ts`：YAML → zod strictObject → `Policy`。caveat 位置直接调 core 的
  `parseCaveat`，不写第二份 schema。报错走 `z.prettifyError`，点名到具体字段。
- `compile.ts`：`compile(policy, {workspace})` → `{grants, denied, contextText, verifiers}`。
  `contextText` 由 `renderContext(taskClass, ttlMs, grants, denied)` 生成，
  函数签名里根本拿不到 policy，从结构上就写不出平行文案。

### 唯一事实来源约束是怎么落地的

三层：

1. `renderContext` 只接受 grants/denied，接触不到 policy 原文。
2. `describe(caveat)` 是穷尽 switch，新增 caveat kind 而不写中文说法，TypeScript 直接报错。
3. 不变量测试：从 contextText 正则抠出所有点分标识符，逐个断言属于
   grants ∪ denied ∪ {META_TOOL}。**已做变异验证**——在模板里塞一句
   "紧急情况可用 fs.chmod"，这条测试立刻红（连带两个快照），还原后恢复绿。

`META_TOOL`（`mandate.request_exception`）是唯一白名单项，理由见 ADR-0004 第 6 条。

### 坑

- **zod 4 的 `superRefine` 换成了 `.check()`**，issue 要自己 push 且必须带 `input`。
- **`z.unknown().transform()` 里报错要用 `ctx.addIssue` + 返回 `z.NEVER`**，
  直接 throw 会变成未捕获异常而不是可读的校验错误。
- `compile` 里 workspace 归一化的 `|| '/'` 分支（workspace 就是根目录）是最后一个
  没覆盖到的分支，补了一条 `/` 的用例才到 100%。
- SPEC §4.2 的 grants 少了 `readOnly`，不补的话 gateway 得再解析一遍 YAML。已加进 SPEC + ADR-0004。

### 下一步（M3）

`packages/gateway`：七步管道。`compile()` 的输出直接喂给它——
`grants` 逐条 `mint`，`readOnly` 进工具注册表，`verifiers` 转手给 workspace。
注意 SPEC §2.2 第 5 步的 realpath 断言是 gateway 的活，core 的 `path_prefix`
只做纯字符串比较（ADR-0003 第 5 条），symlink 逃逸用例必须在 gateway 这层写。

---

## M3 — gateway: 执行管道（2026-08-18）

### 本次做了什么

`packages/gateway` 91 个测试全绿，五个源文件覆盖率全 100%。先写了 67 个全红的测试
（30 条恶意剧本 + 正常流 + 恢复 + 豁免），确认剧本清单后才动实现。

- `gateway.ts`：SPEC §2.2 的七步管道。20 个原因码，每步每种拒绝各一个，全部进 `TraceEvent.reason`。
- `trace-sink.ts`：JSONL 追加写 + seq 续号 + `replayCallCounts`（只数 `call`）。
- `revocations.ts`：控制面 sidecar `state/revocations.jsonl`。
- `approver.ts`：`autoApprover`（测试）与 `cliApprover`（stdin，看不懂/关闭都按拒绝）。
- `testkit.ts`：真实临时目录 + 两条指向 `/etc` 的 symlink 诱饵，恶意剧本跑在真文件系统上。

### 六个决定都在 ADR-0005，这里只说最容易踩的两条

- **吊销走独立 sidecar，不进 trace**。账本（发生过什么）与登记簿（此刻什么在生效）
  生命周期不同，混在一起即便兼容性无虞也是错的归属。纯内存吊销被否掉的理由更硬：
  它会造出一个会说谎的安全控制——操作员信任了一个重启后自动失效的 `revoke()`。
- **元工具有独立配额（5 次/task，含被拒）且超限不惊动审批人**。SPEC 的"被拒不消耗配额"
  约束的是工具配额；照字面执行会让 agent 能用申请轰炸人工审批通道，制造审批疲劳。

### 坑

- **`Omit<TraceEvent, ...>` 会丢掉字段**：`TraceEvent` 是 zod `looseObject` 推出来的，
  带索引签名，`Omit` 之后展开只剩索引签名，`event` 就"消失"了。
  解法是 `Omit<...> & Pick<TraceEvent, 'event'>`，并在构造时显式写 `event: body.event`。
- **realpath 断言不能用 `existsSync`**：它跟随符号链接，悬空 symlink 会被判为"不存在"，
  于是回退到父目录、把链接名当普通段拼回去 → 误判为在根内。
  正确做法是 `lstatSync` 判存在、`realpathSync` 失败即拒。
- **恢复测试里别用旧的 `trace` 对象断言**：重启后的 gateway 用的是新 sink 实例，
  旧 sink 的内存数组不会更新，要直接读文件。
- `insideRoot` 里 `parent === probe` 的守卫在 posix 下不可达（向上一定走到 `/`），
  用 `/* v8 ignore next */` 标注并写明理由，没有为了凑覆盖率去删防御代码。

### 复审后补的三处（都是"机制在场但语义撒谎"型）

1. **吊销 fsync + 级联**。只 append 不 fsync，掉电就复活——窗口从"必然"缩到"几毫秒"，
   但立论是操作员的信念不能被背叛，信念不区分窗口大小。级联更要命：`attenuate`
   的子凭证是新 jti，只吊父等于没吊。现在 `revoke()` 沿谱系展开写入（谱系从 trace 的
   `attenuate` 事件重放），verify 仍是 O(1) 查集合。自环有 `seen` 守卫，有测试。
2. **readOnly 改为也走重写**。跳过重写会打破 read-your-writes：写进 worktree、
   读回原库旧版本，agent 基于自己刚被否定的写入继续推理。这是正确性洞，
   且以最难调试的方式出现（每一步都"成功"）。连带把 `logicalRoot` 从
   `WorkspaceBinding` 撤掉——它的唯一动机就是给旧版 readOnly 当基准。
3. **缺失段禁止 `..` / `.`**。原来先 `resolve()` 做词法折叠，
   而 `link-dir/../passwd` 折成工作区内的 `passwd` 看着安全、内核实际落到 `/passwd`——
   折叠会把逃逸藏起来。现在一律拒，不折叠。

**复审第二轮又补了级联的闭合性**：级联只覆盖"吊销那一刻已存在的后代"，
还有两条路能长出新后代——

- `Gateway.attenuate` 现在**先跑完整 verify（含 revoked）**才允许衰减。
  core 的 `attenuate` 是不碰登记簿的纯函数，这是服务层的义务；不堵的话，
  持有已吊销父凭证的一方能靠"生孩子"造出不在登记簿里的新 jti。
  Phase 2 给 sub-agent 发窄凭证时会有更多衰减入口，这条义务对所有入口成立。
- 谱系的记录约定写进 ADR 并加了测试：`attenuate` 事件的 `jti` 记子、`meta.parent` 记父。
  `TraceEvent` 只有一个 `jti`，一条边需要两端——没这个约定，"从 trace 重放谱系"就是空话。
- 登记簿首次创建时连**目录项**一起 fsync（只 fsync 文件 fd，掉电后文件可能整个消失）。

测试 91 → 106。

### 下一步（M4）

`packages/workspace` 的 `Transaction` 要实现 gateway 的 `WorkspaceBinding` 接口
（`root` / `rewrite` / `queueIntent`，SPEC §3.1 已同步）。
**worktree 初始化要负责 untracked 文件**（`node_modules` 等 post-create 装依赖）——
readOnly 现在读的是 worktree，缺依赖会直接暴露成读不到文件，别再想着"读原库"绕过去。
`execa` 还没装。verifier 列表从 compiler 的 `compile().verifiers` 拿，
注意 Hard rule #4：workspace 不得提供任何运行时改 verifier 的 API。
`SideEffectIntent` 的形状已经在 gateway 侧定死了，M4 直接复用别另起一份。

---

## M4 — workspace: 事务与 verifier 门（2026-08-18）

### 本次做了什么

`packages/workspace` 54 个测试全绿，`transaction.ts` / `verifier.ts` 覆盖率 100%。
全部跑在**真实的临时 git 仓库**上（`git init -b main` + 一个初始提交），
worktree、分支、merge、冲突都是真的，没有 mock git。

- `transaction.ts`：`beginTransaction` → `Transaction { id, root, rewrite, queueIntent, commit, rollback }`
- `verifier.ts`：`runVerifier`（三态）/ `runVerifiers`（顺序执行，遇到第一个不通过即停）
- `types.ts`：`SideEffectIntent` / `Transaction` 等类型的归属地，gateway 直接复用

commit 门的顺序与 SPEC 一致，且每一步的失败语义都有测试：
**verifier 全绿 → git add + commit → merge --no-ff → 逐条执行 intent 队列 → 落 commit trace**。

### 决定都在 ADR-0006，这里只提两条最容易踩的

- **verifier 跑的是还没 git add 的工作树**。先验再 commit，失败路径就只是"删掉 worktree"，
  没有任何需要撤销的 git 对象。先 commit 再验的话，失败时要收拾一个已存在的提交。
- **Hard rule #4 靠"拷贝 + 冻结 + 无成员"三件套落实**，不是靠"不提供 API"这句话。
  三条测试钉住：`Object.keys(tx)` 恰好六个成员且没有一个名字沾 `verif`；
  begin 之后清空调用方的数组无效；begin 之后改调用方的 spec 对象也无效。
  拷贝之前，传引用就等于给了一个隐式写入口。

### 坑

- **`Omit<TraceEvent, ...>` 是个隐藏 bug**（M3 就埋下了，这次才暴露）。`TraceEvent` 是
  zod `looseObject`，带索引签名，`Omit` 之后具名字段全部消失，`meta` / `reason` 退化成
  索引签名上的 `any`——写测试断言 `event.meta?.['commit']` 时 tsc 才报出来。
  已把 `TraceEventBody` 上移到 core 并改成 `Pick` 逐字段列出，gateway 与 workspace 共用。
- **git 需要提交身份**。fixture 与实现里的 commit / merge 都用 `-c user.name=... -c user.email=...`
  显式带上，不依赖开发机的全局 git 配置，否则 CI 上会挂。
- **`git worktree add` 要求分支不存在**，所以同一个 task id 开两次事务会直接抛——
  这是对的（有测试），但意味着重试要换 id。
- 冲突测试是真冲突：两个事务改同一文件，先提交的赢，后提交的拿 `MERGE_FAILED`，
  主分支停在第一个且工作树干净。

### 下一步（M5）

五个剧本要把四个包串起来：`compile()` 的 verifiers 喂给 `beginTransaction`，
`grants` 逐条 `mintGrant`，`Transaction` 直接当 gateway 的 `WorkspaceBinding`
（类型上已经是 `Pick<Transaction, ...>`，不用适配层）。
gateway 的 `runIntent` 要接回工具注册表里的 handler ——
目前 `beginTransaction` 只认注入的 `runIntent`，M5 负责把这根线接上。
剧本 4（回滚流）直接用 `expectValue` 那种 shell verifier 就够，不必真跑 pnpm test。

---

## M5 — 端到端 demo + 行为回归基线（2026-08-18）

### 本次做了什么

`examples/e2e-demo` 14 个测试全绿，`pnpm demo:gateway` 五个剧本全过，`pnpm replay` 零 diff。

- `world.ts`：把四个包接成一个可跑的世界——`parsePolicy` → `compile` →
  `beginTransaction`（verifiers 来自 compile）→ `createGateway`（workspace 直接传 `Transaction`）
  → 逐条 `mintGrant`。`runIntent` 从工具注册表里查 handler，M4 留下的那根线接上了。
- `scenarios.ts`：SPEC §5 的五个剧本，每个返回一组具名 check。
  demo 打印它们，vitest 断言它们全为真——**同一份剧本，两种消费方式**，不存在"demo 过了但测试没测"。
- `normalize.ts` + `replay.ts`：归一化 + 逐行 diff，基线在 `examples/e2e-demo/fixtures/`。
- `policies/demo.yaml`：限额压小、verifier 换成秒级 shell 断言，但代码路径与生产完全相同。

### 归一化的取舍（细节在 ADR-0007）

去掉 `ts` / `argsDigest` / `resultDigest` / `meta.commit` / `meta.durationMs`；
`jti` 与 `meta.parent` 换成按**首次出现顺序**分配的 `jti#N` 别名。
别名而不是直接删掉，是因为"哪几条事件同属一枚凭证""凭证按什么顺序铸造"本身就是授权语义。

灵敏度有两条测试守着：把 `max_calls` 从 3 收到 1、把 `path_prefix` 从 `src` 改到 `other`，
各自都必须产生 diff。实测收紧 max_calls 后 diff 正是 `call` → `blocked/VERIFY_CALLS_EXHAUSTED`。

### 坑

- **`--update` 要写成 `pnpm replay -- --update`**，少一个 `--` 参数就传不进去。
  README 里写全了。
- 剧本 3 的"被拒"用的是"拿 fs.write 的凭证硬闯 git.push"（→ `TOOL_MISMATCH`），
  而不是不带 token 调用（那会是 `PARSE_MALFORMED`，演示不出"越权"的意思）。
- demo policy 的 `path_prefix` 是 `{workspace}/src`，所以剧本 4 的 BROKEN 标记文件
  必须写在 `src/` 下，verifier 也得写成 `test ! -e src/BROKEN.txt`——
  否则写入会在 caveat 那一步就被挡下，根本走不到 verifier 门。
- README 里那段 diff 示例是**真跑出来的**，不是手写的。

### 下一步（M6）

- 变异测试抽查：把 `verify` 里的六个检查逐一注释掉，确认每次至少一个测试红。
  `pnpm replay` 也应该红——这是它作为回归门的价值证明，值得一并记录。
- `docs/THREAT-MODEL.md`：ADR-0005 的"留给 M6 威胁模型的两条未防"已经写好了
  （trace 不 fsync、check-to-use TOCTOU），直接搬过去再补齐其余。
- ADR 已有 0001–0007，M6 只需检查有没有遗漏的决定。

---

## M6（进行中）— 变异测试抽查 + 威胁模型（2026-08-18）

M6 四项里做完前两项，后两项（ADR 补齐、HANDOFF 汇总 + Phase 2 接入点）还没做。

### 变异测试抽查

`pnpm mutation-check`（脚本 `scripts/mutation-check.mjs`，跑完自动还原并重新构建）
逐一把 `core.verify` 的六个关键检查改成永不触发。**七条变异全部被杀死**，
详表在 [MUTATION-REPORT.md](MUTATION-REPORT.md)。

两个关于测试基建本身的发现，比变异结果本身更值得记：

1. **跨包验证必须先构建**。第一版脚本只改源码就跑 gateway 测试，六条变异的 gateway
   红数全是 0——不是 gateway 没测到，是它通过 `dist` 引用 core，压根还在跑旧代码。
   现在每条变异后先 `tsc -b`。将来任何"改 A 包验证 B 包"的操作都要注意这一条。
2. **`pnpm replay` 抓不到签名校验被删**（实测零 diff）。五个剧本里没有伪造凭证的路径，
   所以那条校验删了也看不出差别。replay 是**行为基线**不是安全预言机——
   它抓得住 caveat 限额/路径前缀/原因码/事件顺序的变化（M5 有常驻测试验证灵敏度），
   抓不住"某条校验被删而剧本恰好不触发它"。守签名的是单测与恶意剧本（M2 变异下红了 16 个）。

M1a（删掉结构校验）是**等价变异**：删掉之后 `parsed.value` 是 undefined，
`signatureMatches` 解构即抛，被 fail-closed 的 catch 兜成 `MALFORMED`，对外行为不变。
实测四种畸形输入仍全部被拒。为确认结构校验真有人守，另加 M1b（改成 `return ok(undefined)`
的真 fail-open），立刻红 15 个。

### 威胁模型

[THREAT-MODEL.md](THREAT-MODEL.md)：信任模型 + 四层"已防"（凭证 / 参数 / 事务 / 审批账本）
逐条链接到测试文件，加八条"未防"。

写的过程中发现 Hard rule #1（零密钥）**没有任何自动化守卫**，只靠代码审查。
既然成本只有一个测试文件，就直接补上了而不是列进"未防"：
[hard-rules.test.ts](../examples/e2e-demo/src/hard-rules.test.ts) 扫
core/workspace/compiler/demo 的源码，断言零 `process.env` 读取、密钥字面量必须 `TEST_` 前缀。
两条断言都做了变异验证（往 core 里塞 `process.env`、把假密钥改成 `sk_live_`，各自都红）。
第三条测试断言"扫描确实读到了文件"——防止路径写错导致空数组恒等于空数组。

### 剩下的两项

- **ADR 补齐**：现有 0001–0007。需要过一遍看有没有做过但没记的决定。
- **HANDOFF 汇总 + Phase 2 接入点**：ADR-0005 已经预埋了"账本 vs 登记簿"在信用账本上的复用，
  ADR-0007 预埋了"基线会红一次"，THREAT-MODEL §2.1 预埋了非对称签名的切换点。
