# 变异测试抽查报告

日期: 2026-08-18 · 对象: `core.verify` 的六个关键检查 · 复现: `pnpm mutation-check`

方法：逐一把 `packages/core/src/token.ts` 里的一个检查改成永不触发，跑
`@mandate/core` 与 `@mandate/gateway` 两套测试，看有没有变红。**变异存活 = 一个没人守着的检查。**
脚本在 `scripts/mutation-check.mjs`，跑完自动还原并重新构建。

## 结果

| # | 被删的检查 | core 红 | gateway 红 | 结论 |
|---|---|---|---|---|
| M1a | 结构校验（`parseToken`）— 删掉 | 0 | 0 | **等价变异**，见下 |
| M1b | 结构校验 — 改成放行（真 fail-open） | 13 | 2 | ✓ 被杀死 |
| M2 | 签名校验（`BAD_SIG`） | 11 | 5 | ✓ 被杀死 |
| M3 | caveat 合法性 / 未知 kind | 6 | 1 | ✓ 被杀死 |
| M4 | 吊销（`REVOKED`） | 2 | 7 | ✓ 被杀死 |
| M5 | 过期（`EXPIRED`） | 3 | 1 | ✓ 被杀死 |
| M6 | 调用次数（`CALLS_EXHAUSTED`） | 3 | 1 | ✓ 被杀死 |

七条变异全部被杀死（M1a 为语义等价，见下）。

## M1a 为什么存活：它是等价变异，不是测试缺口

把 `if (!parsed.ok) return parsed;` 删掉之后，`parsed.value` 是 `undefined`，
下一行 `signatureMatches(token, ...)` 解构 `undefined` 立刻抛异常，
被 `verify` 外层那个 fail-closed 的 `catch` 兜住，仍然返回 `MALFORMED`。
实测（在打了变异的构建产物上直接调用 `verify`）：

```
null       → MALFORMED
{}         → MALFORMED
{"v":2}    → MALFORMED
"nope"     → MALFORMED
```

也就是说，删掉这个检查**不改变对外行为**——这正是 Hard rule #2（fail-closed）
那个 catch 存在的意义：它是第二层，专门接住第一层漏掉的东西。

为了确认结构校验本身确实有测试守着，加了 M1b：把它改成 `return ok(undefined)`
（真正的 fail-open，畸形 token 直接放行），立刻红了 15 个测试。

## 两个关于测试基建本身的发现

**1. gateway 与 e2e 通过 `dist` 引用 core，不重新构建变异传不过去。**
第一版脚本只改源码就跑 gateway，六条变异的 gateway 红数全是 0——不是 gateway 没测到，
是它压根还在跑旧的 core。脚本现在每条变异后先 `tsc -b` 再跑下游包。
**任何"跨包"的验证都要先构建**，这一条同样适用于将来的人。

**2. `pnpm replay` 抓不到签名校验被删。** 在 M2 变异下重放五个剧本，结果是零 diff。

原因很直白：五个剧本演的是"守规矩的 agent + 越权路径 + 配额耗尽"，
**没有任何一条剧本发送伪造凭证**，所以签名校验被删了也看不出差别。

这不是 bug，是回归门的定位问题：`replay` 是**行为基线**（对外可观测行为有没有变），
不是安全预言机。它确实抓得住 caveat 限额、路径前缀、拒绝原因码、事件顺序的变化
（M5 有两条测试常驻验证这个灵敏度），但抓不住"某条校验被悄悄删掉而剧本恰好不触发它"。

守住签名的是 `packages/core/src/token.test.ts` 的 BAD_SIG 分支、
`properties.test.ts` 的 P2 性质测试、以及 `packages/gateway/src/malicious.test.ts`
的 S01–S04——M2 变异下它们红了 16 个。

**给 Phase 2 的建议**：如果要让 `replay` 也覆盖伪造类攻击，需要加一条"篡改流"剧本
（SPEC §5 现在只定义了五条，加剧本要先改 SPEC）。在那之前，别把 replay 的绿当成安全保证。
