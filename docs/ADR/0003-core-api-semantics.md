# ADR-0003: core 包的 API 语义细节

日期: 2026-08-18 · 状态: 已接受 · 关联: SPEC §1

SPEC 定了签名与失败码骨架，实现时以下细节需要定死。每条都有对应测试。

## 决定

1. **Result 形状**：`{ ok: true; value } | { ok: false; reason }`（照 CLAUDE.md）。
   void 场景 `value: undefined`。
2. **过期边界取严**：`now >= exp` 即过期。`expires_at` caveat 同规则，与 `exp` 取更早者。
3. **mint 抛错不返回 Result**：SPEC 签名就是直接返回 token。非法 ttl / 空 tool /
   未知或畸形 caveat 都在铸造期抛——调用方是 gateway 自己，属编程错误，不该进入正常控制流。
4. **verify 检查顺序固定**：结构(MALFORMED) → 签名(BAD_SIG) → caveat 合法性 →
   吊销 → 过期 → 次数。所以"未知 kind + 签名合法"才报 `UNKNOWN_CAVEAT`；
   签名先挂的伪造 token 报 `BAD_SIG`，不泄漏内部约束。
5. **path_prefix 是纯字符串逻辑**：相对路径按前缀解析（`src/a.ts` → `<prefix>/src/a.ts`），
   `posix.normalize` 后按路径分段比较（`/workspace-evil` 不算 `/workspace` 内）。
   realpath 与 symlink 逃逸归 gateway（SPEC §2.2 第 5 步）——core 零 IO。
6. **声明了 pathArg 但 args 里没有该键 → 放行**：没有路径可查。
   工具注册表声明错是 gateway 的责任，不在 core 兜底。
7. **失败码集合**（SPEC 未定义的部分）：
   - `CaveatViolation`: `PATH_ESCAPE` / `ARG_MISMATCH` / `ARG_MISSING` /
     `BAD_PATTERN` / `ARG_TOO_LONG` / `UNKNOWN_CAVEAT` / `MALFORMED_CAVEAT`
   - `AttenuateFailure`: `TTL_EXTENDS` / `NO_OP` / `UNKNOWN_CAVEAT` /
     `MALFORMED` / `SOURCE_INVALID`
8. **uuid v7 自实现**：node:crypto 只有 v4。12 行（48 位毫秒时间戳 + 74 位随机 +
   版本/变体位），不引 `uuid` 包。
9. **attenuate 先校验源 token**：签名不合法或已过期的凭证不能被衰减
   （`SOURCE_INVALID`），否则等于给未验证凭证续命。次数与吊销不参与——
   衰减本身不是一次调用。
10. **NaN/Infinity 不可能出现在线上 token**：canonicalize 遇到非有限数直接抛，
    JSON 也无法表示，所以值域校验不必覆盖它们。

## 后果

- SPEC §1.2 的 `attenuate(token, add, secret)` 增加了可选第四参 `{ now?: Date }`。
  默认取真实时钟，注入时钟只为测试确定性。这是对 SPEC 的**增量**，不破坏原签名。
- 第 6 条是一处刻意的信任转移：core 假定 gateway 的 `pathArgs` 声明是对的。
  威胁模型里要写明（M6）。
