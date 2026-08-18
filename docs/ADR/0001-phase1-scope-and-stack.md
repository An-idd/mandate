# ADR-0001: Phase 1 范围与技术栈

日期: 2026-08-18 · 状态: 已接受

## 决定
Phase 1 只做宿主无关最小闭环（token/gateway/workspace/compiler + e2e demo），
TypeScript + pnpm workspaces，HMAC 签名，git worktree 事务，JSONL trace。
信用账本、双环学习、pi/dsh 适配器推迟到 Phase 2/3。

## 理由
- 差异化在闭环而非单点，但闭环的地基（trace schema、凭证语义）必须先立住
- TS 与两个候选宿主（pi、dsh）同生态，适配器成本最低
- HMAC 够用且零依赖；sig 算法通过 token.v 字段管理，未来可换非对称/Biscuit 而不破坏兼容

## 后果
- gateway 与铸造方必须同进程/同信任域（HMAC 对称密钥的固有限制），跨信任域委托是 Phase 2 换签名方案的触发条件
- trace schema 从 M1 起冻结为只增不改
