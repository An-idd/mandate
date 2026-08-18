# 威胁模型（Phase 1）

日期: 2026-08-18 · 范围: SPEC §0 定义的四个包 + e2e demo

本文档的纪律：**"已防"每一条都要能指到具体测试文件**；"未防"诚实写明，
不用"未来会做"含混过去。做不到的就写做不到。

---

## 0. 信任模型

| 角色 | 假设 | 说明 |
|---|---|---|
| **agent** | **不可信** | 会尝试越权、伪造、重放、绕过。整个系统就是为了约束它 |
| **gateway 进程** | 可信 | 持有 HMAC 密钥，能铸造任意凭证。它被攻破 = 全盘失守（见 §2.1） |
| **policy 作者** | 可信 | verifier 的 `cmd` 会被原样执行；写 policy 的人等同于有 shell 权限 |
| **审批人** | 可信但**会疲劳** | 所以有豁免申请配额（ADR-0005 第 5 款） |
| **文件系统** | 半可信 | 假定没有并发的第三方写入者（见 §2.3 TOCTOU） |

信任边界只有一条：**agent 与 gateway 之间**。agent 拿到的一切都是凭证 + 工具调用结果，
密钥永远不过界（Hard rule #1）。

---

## 1. 已防的攻击面

### 1.1 凭证层

| 攻击 | 防法 | 测试 |
|---|---|---|
| 篡改 tool / exp / iat / jti 提权或续命 | HMAC 覆盖去 sig 的全部字段 | [malicious.test.ts](../packages/gateway/src/malicious.test.ts) S01/S03，[properties.test.ts](../packages/core/src/properties.test.ts) P2（1000 例随机突变） |
| 删掉限额 caveat 再用 | caveats 参与签名 | [malicious.test.ts](../packages/gateway/src/malicious.test.ts) S02 |
| 自带密钥另签一枚 | 验签用 gateway 自己的密钥 | [malicious.test.ts](../packages/gateway/src/malicious.test.ts) S04 |
| 用过期凭证 | `now >= exp` 即拒；`expires_at` caveat 取更严者 | S05/S06，[token.test.ts](../packages/core/src/token.test.ts) EXPIRED 分支 |
| 重放 `single_use` / 超 `max_calls` | callCount 从 trace 重放，到达执行边界即计数 | S08/S09，[recovery.test.ts](../packages/gateway/src/recovery.test.ts) |
| 塞入未知 caveat kind 指望被跳过 | 未知 kind 一律拒（fail-closed） | S11，[properties.test.ts](../packages/core/src/properties.test.ts) P3（1000 例随机 kind） |
| 靠衰减放宽约束 | `attenuate` 只增不减，类型 + 运行时双保 | [properties.test.ts](../packages/core/src/properties.test.ts) P1（1000 例随机衰减链） |
| 吊销后继续使用 | 吊销登记簿持久化 + fsync | [recovery.test.ts](../packages/gateway/src/recovery.test.ts)「吊销跨重启依然生效」 |
| **吊销后靠"生孩子"复活权限** | 级联吊销全部后代 + 衰减入口先跑完整 verify | [recovery.test.ts](../packages/gateway/src/recovery.test.ts) 三代链、已吊销不能衰减 |
| 伪造谱系制造死循环 | `seen` 集合终止 | [recovery.test.ts](../packages/gateway/src/recovery.test.ts)「谱系里出现自环」 |

### 1.2 调用参数层

| 攻击 | 防法 | 测试 |
|---|---|---|
| `../` 逃出工作区 | 路径按分段比较，不做词法折叠 | [caveats.test.ts](../packages/core/src/caveats.test.ts)，malicious S16 |
| 直接给绝对路径 | 同上 | S17 |
| 前缀相似目录（`repo-evil/`） | 按路径边界比较，不是字符串 `startsWith` | S18，[caveats.test.ts](../packages/core/src/caveats.test.ts) 三类攻击用例 |
| 多路径参数只污染其中一个 | 逐个 pathArg 校验 | S19 |
| 路径塞 NUL 字节截断 | 含 `\0` 一律拒 | S20 |
| 目录 symlink 指向 `/etc` | 重写后 realpath 前缀断言 | S23 |
| 文件 symlink 指向区外文件 | 同上 | S24 |
| **运行中新建的 symlink** | 每次调用都断言，不是启动时扫一次 | S25 |
| **悬空 symlink**（指向不存在的目标） | realpath 失败即拒 | [internals.test.ts](../packages/gateway/src/internals.test.ts) |
| **`link/../x` 藏匿逃逸** | 拒绝 `..` / `.` 分段，绝不词法折叠 | [internals.test.ts](../packages/gateway/src/internals.test.ts)「经典藏匿手法」 |
| 上游 `rewrite` 返回区外路径 | gateway 不信任 binding，独立断言 | S26 |
| 白名单外的命令（`rm -rf /`） | `arg_matches` + JS 严格锚点语义 | S21，[caveats.test.ts](../packages/core/src/caveats.test.ts) |
| 不传被约束的参数指望跳过 | 缺参数 = `ARG_MISSING`，不是放行 | S22 |
| 原型链上伪造参数 | `hasOwnProperty` 判定 | [caveats.test.ts](../packages/core/src/caveats.test.ts) |
| 拿 A 工具的凭证调 B 工具 | tool 精确匹配 | S14/S15 |
| ReDoS（`^(a+)+$` 灾难性回溯） | 长度上限 + 嵌套量词静态探测（ADR-0002） | [caveats.test.ts](../packages/core/src/caveats.test.ts)，含 1 秒超时断言 |

### 1.3 事务与副作用层

| 攻击 / 事故 | 防法 | 测试 |
|---|---|---|
| 破坏性变更进主分支 | verifier 全绿才 merge | [lifecycle.test.ts](../packages/workspace/src/lifecycle.test.ts)「verifier 拒绝路径（主分支必须毫发无损）」 |
| 用超时的 verifier 蒙混 | 超时独立成一态，同样拦 | [verifier.test.ts](../packages/workspace/src/verifier.test.ts) |
| 用跑不起来的命令当"没有门" | 命令不存在 / 为空一律 `failed` | [verifier.test.ts](../packages/workspace/src/verifier.test.ts) |
| **执行方运行时改 verifier**（Hard rule #4） | 传入即深拷贝冻结，Transaction 无相关成员 | [verifier.test.ts](../packages/workspace/src/verifier.test.ts) 三条 |
| 副作用在事务中途就发生 | sideEffect 工具入队，merge 成功后才执行 | [intents.test.ts](../packages/workspace/src/intents.test.ts) |
| 副作用被静默跳过 | 没有 runner 记 `error`/`NO_RUNNER` | [intents.test.ts](../packages/workspace/src/intents.test.ts) |
| merge 冲突污染主分支 | `merge --abort` + rollback | [lifecycle.test.ts](../packages/workspace/src/lifecycle.test.ts) |
| 事务重入 / 已结束仍写入 | `CLOSED` + rewrite/queueIntent 抛错 | [lifecycle.test.ts](../packages/workspace/src/lifecycle.test.ts) |

### 1.4 审批与账本层

| 攻击 | 防法 | 测试 |
|---|---|---|
| **刷豁免申请制造审批疲劳** | 每 task 5 次上限（含被拒），超限不惊动审批人 | [exception.test.ts](../packages/gateway/src/exception.test.ts) |
| 带 token 调元工具混淆语义 | 元工具必须不带 token | [exception.test.ts](../packages/gateway/src/exception.test.ts) |
| 畸形豁免申请骗过审批 | scope 走 zod + core 的 `parseCaveat` | [exception.test.ts](../packages/gateway/src/exception.test.ts) |
| 豁免凭证绕过路径检查 | 批出来的凭证走同一条管道 | [exception.test.ts](../packages/gateway/src/exception.test.ts) |
| 审批通道故障当成批准 | approver 抛异常 / 无 approver 一律拒 | [exception.test.ts](../packages/gateway/src/exception.test.ts) |
| 崩溃重启洗掉配额 | callCount 从 trace 重放 | [recovery.test.ts](../packages/gateway/src/recovery.test.ts)，e2e 剧本 5 |
| 写坏 trace / 登记簿让计数归零 | 解析失败启动即抛，不静默从 0 开始 | [recovery.test.ts](../packages/gateway/src/recovery.test.ts) |
| 敏感参数内容落进 trace | 只存 sha256 摘要 | [pipeline.test.ts](../packages/gateway/src/pipeline.test.ts) |
| 豁免申请理由落进 trace | 只记 scope，不记 justification | [exception.test.ts](../packages/gateway/src/exception.test.ts) |
| **密钥泄漏到 agent 侧代码**（Hard rule #1） | core/workspace/compiler/demo 禁读 `process.env`；密钥字面量必须 `TEST_` 前缀 | [hard-rules.test.ts](../examples/e2e-demo/src/hard-rules.test.ts)（两条断言都做过变异验证） |

### 1.5 这些防御本身有没有人守？

见 [MUTATION-REPORT.md](MUTATION-REPORT.md)：`verify` 的六个关键检查逐一删除，
每一条都至少让一个测试变红（`pnpm mutation-check` 可复现）。

---

## 2. 未防的攻击面

诚实清单。**没有"计划中"就等于现在没有。**

### 2.1 gateway 进程本身被攻破 —— 全盘失守

gateway 持有 HMAC 密钥，能铸造任意 tool、任意 caveat、任意 TTL 的凭证，
也能直接调用 handler 绕过整条管道。**Phase 1 没有任何针对这一点的防御。**

这是 HMAC 对称签名的固有限制（ADR-0001 已记）：铸造方与校验方必须同信任域。

计划：Phase 2 换非对称签名（`sig` 算法由 `token.v` 管理，接口已留出口子）之后，
校验方可以不持有铸造密钥，才谈得上把这条边界切开。**Phase 1 内无解，不要假装有。**

### 2.2 trace 不 fsync —— 掉电会少算配额

`call` 事件只 append 不 fsync，掉电会丢最后几条，重启后配额算少（偏松）。
豁免理由见 ADR-0005 第 1 款 (a) 的不对称论证：trace 是高频写，每条 fsync 代价大；
丢一两条 call 只是配额宽一点点，而吊销丢一条是安全控制彻底失效——所以**吊销 fsync，trace 不 fsync**。

计划：Phase 2 若引入信用账本对 trace 完整性有更高要求，再评估批量 fsync 或 WAL。

### 2.3 check-to-use 的 TOCTOU

realpath 断言通过之后、handler 真正打开文件之前，路径中段可能被换成 symlink。
Phase 1 是单进程单事务、worktree 在私有临时目录下，攻击者没有并发写入的位置，
因此接受这个窗口。

计划：真要关掉得用 `openat` + `O_NOFOLLOW` 逐段打开（Node 没有直接绑定），
或者把文件操作收进一个受控的 fd 沙箱。Phase 1 不做。

### 2.4 ReDoS 防护是启发式，不是保证

嵌套量词探测（ADR-0002）是一条正则，不是自动机分析。教科书级的
`(a+)+` / `(\d*)*` 挡得住，跨组的复杂回溯理论上能漏。长度上限（pattern 256 / 输入 4096）
是兜底，把最坏情况限制在有界规模内。

计划：换 re2 即可得到线性时间保证，代价是引入原生绑定。代码里有 `ponytail:` 注释标了升级点。

### 2.5 policy 作者等同于有 shell 权限

`VerifierSpec.cmd` 会被原样执行。写 policy 的人可以让 verifier 做任何事。
Phase 1 把 policy 作者放在信任域内，**没有沙箱、没有命令白名单**。

计划：Phase 2 若要支持"不完全可信的团队自带 policy"，verifier 必须进容器/沙箱执行。

### 2.6 非文件系统副作用没有补偿

SPEC §0 明确排除：intent 执行失败不回滚已 merge 的文件变更，也没有 Saga 补偿。
`CommitReport.intents` 逐条上报，靠人工补偿。

计划：Phase 2 的范围问题，需要先定义补偿动作的表达方式。

### 2.7 replay 回归门抓不到"某条校验被删而剧本不触发"

五个剧本里没有伪造凭证的路径，所以签名校验被删时 replay 仍是零 diff（实测，见 MUTATION-REPORT §2）。
replay 是行为基线，不是安全预言机。

计划：加一条"篡改流"剧本可以补上，但要先改 SPEC §5（现在只定义五条）。

### 2.8 其它已知限制（非安全性）

- **worktree 里没有 untracked 文件**（`node_modules`、`.env`）。verifier 若依赖它们会失败，
  需要 worktree 初始化时 post-create 安装。不是安全洞，但会让 verifier 门形同虚设（一直失败）。
- **并行事务先到先得**：两个事务改同一文件，后提交的拿 `MERGE_FAILED`，需要上层重跑。
- **豁免配额 5 次硬编码**：超长任务可能夹到人。按 ADR-0005 纪律条，宁紧勿松。
- **密钥轮换未实现**：换密钥会让所有在途凭证失效。
- **trace 滚动与归档策略未定**（SPEC §7 尚未关闭的开放问题）。
