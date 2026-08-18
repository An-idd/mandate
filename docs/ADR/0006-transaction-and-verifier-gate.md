# ADR-0006: 事务边界与 verifier 门的取舍

日期: 2026-08-18 · 状态: 已接受 · 关联: SPEC §3

## 1. verifier 跑在工作树状态上，不要求先 commit

SPEC 的顺序是"运行 verifier 套件 → 全绿 → git merge"。按字面实现：
verifier 在 worktree 根上跑，跑的是 agent 刚写完、**还没 git add** 的工作树。
全绿之后才 `git add -A` + `commit` + `merge --no-ff`。

**理由**：先 commit 再验，失败时就要收拾一个已经存在的提交；先验再 commit，
失败路径就只是"删掉 worktree"，没有任何需要撤销的 git 对象。
失败路径越短越可信。

## 2. 跑不起来的门等于没有门 → 一律算 failed

命令不存在、命令为空（`cmd: []`）、无法 spawn，全部记 `failed` 而不是跳过。
超时**独立成一态** `timeout`，不混进 `failed`——两者的运维含义不同：
failed 是"代码有问题"，timeout 是"门本身需要调整或环境有问题"，
rollback 的 reason 也据此区分（`VERIFIER_FAILED:x` / `VERIFIER_TIMEOUT:x`）。

套件顺序执行，遇到第一个不通过即停：后面的门没有意义，也省 CI 时间。

## 3. merge 冲突按 rollback 处理

SPEC 只写了 verifier 失败的语义，没写 merge 失败。决定：
`git merge --abort` → 不执行 intents → 按 rollback 清理 worktree 与分支 →
返回 `MERGE_FAILED` 并带上 git 的原始输出。

**理由**：与 verifier 失败同构——**主分支必须毫发无损**。
冲突意味着并行的另一个事务已经改了同一处，让人（或上层编排）重跑比自动解冲突安全得多。
Phase 1 不做自动 rebase 重试。

## 4. 成功提交后清理 worktree 与分支

变更已经在 merge commit 里，`--no-ff` 保证历史上留得下这次事务的形状，
分支本身没有额外信息。留着只会让 `git branch` 越来越长，
且下一个同 id 的事务会因为分支已存在而起不来。

## 5. 副作用队列：不阻断、逐条上报、没执行器就报错

一条 intent 失败不阻断后续（它们之间没有声明过依赖关系），
每条的结果都进 `CommitReport.intents`，失败的额外落 `error` trace。
Phase 1 不回滚已 merge 的文件变更（SPEC §3.3 明写的简化）。

**没有注入 `runIntent` 时，每条记 `error` / `NO_RUNNER`，而不是静默跳过。**
静默跳过就是"队列机制在场但语义撒谎"——调用方会以为副作用执行了
（同 ADR-0005 第 1 款的论证模式）。

## 6. Hard rule #4 的落实方式

verifier 套件只在 `beginTransaction` 时传一次，进来就**深拷贝 + 冻结**，
`Transaction` 上没有任何读它或写它的成员。三条测试钉住：

- `Object.keys(tx)` 恰好是 SPEC 声明的六个成员，没有一个名字沾 `verif`
- begin 之后清空/替换调用方手里的数组 → 本次事务照常按原套件拒绝
- begin 之后改调用方手里的 spec 对象（把 cmd 换成 `exit 0`）→ 同样无效

只写"不提供 API"是不够的：拷贝之前，传引用就等于给了一个隐式的写入口。

## 后果

- `SideEffectIntent` / `Transaction` 的类型定义归 `@mandate/workspace`，
  gateway 的 `WorkspaceBinding` 直接写成 `Pick<Transaction, 'root'|'rewrite'|'queueIntent'>`，
  两个包对同一形状零重复。
- `TraceEventBody` 上移到 `@mandate/core`（gateway 与 workspace 共用）。
  顺带修了一个隐藏 bug：它原先是 `Omit<TraceEvent, ...>`，而 `TraceEvent` 是
  zod `looseObject` 带索引签名，`Omit` 之后具名字段全没了，`meta`/`reason` 退化成 `any`。
  改成 `Pick` 逐字段列出。
- 并行事务靠"各自的 worktree + 各自的分支"隔离，冲突留到 merge 阶段暴露。
  这意味着两个事务改同一文件时，先提交的赢，后提交的拿 `MERGE_FAILED`——
  有测试钉住这个顺序语义。
