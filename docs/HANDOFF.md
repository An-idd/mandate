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
