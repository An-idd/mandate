# ADR-0004: policy 双编译的取舍

日期: 2026-08-18 · 状态: 已接受 · 关联: SPEC §4

## 决定

1. **caveat 不写第二份 schema**。policy 的 zod schema 里，caveat 位置是
   `z.unknown().transform()` 调 core 的 `parseCaveat`。policy 与运行时对
   "什么是合法 caveat"只有一个事实来源；core 加一个 kind，policy 自动接受。
2. **grants 增加 `readOnly` 字段**（SPEC §4.2 原本只有 tool/caveats/ttlMs）。
   `read_only` 是 gateway 建工具注册表要用的（SPEC §2.1），编译器是唯一读 policy 的地方，
   不透传就意味着 gateway 得再解析一遍 YAML。SPEC 已同步。
3. **`{workspace}` 只在 `path_prefix` 的 value 里替换**。往 `arg_matches` 的正则里插路径
   会引入转义歧义（路径含 `.` `+` 就变成通配），往 `arg_equals` 插也没有已知用例。
   替换后若任何 caveat 字符串里仍残留 `{...}`，`compile` 抛错——policy 把
   `{workspce}` 写错字时，绝不能静默产出一个字面量前缀的凭证。
4. **`compile` 抛错不返回 Result**。policy 已过 schema，剩下的失败（workspace 不是绝对路径、
   残留占位符）都是编排错误，与 `mint` 同理（ADR-0003 第 3 条）。
5. **policy schema 用 strictObject**。拼错的键（`read_ony`）必须报错而不是静默忽略——
   静默忽略一个 `granted: false` 的拼写错误等于静默提权。
   同理：工具重名拒（授权范围有歧义）、`granted: true` 带 hint 拒、`granted: false` 带 caveats 拒。
6. **contextText 里唯一允许的非 policy 工具名是 `META_TOOL`**
   （`mandate.request_exception`，SPEC §2.4 的内建元工具）。
   它以导出常量参与文本生成，不变量测试把它加进白名单。

## 后果

- 不变量测试的执行手段是"从 contextText 里正则抠点分标识符，逐个断言属于
  grants ∪ denied ∪ {META_TOOL}"。若某天 path_prefix 指向一个带点的路径
  （如 `/ws/a.b`），这条测试会误报——届时应改成给路径加引号或包裹反引号，
  而不是放宽断言。
- policy 作者写 hint 时若提到其它工具名，不变量测试会红。这是有意的：
  hint 里的工具名同样是"说给 agent 听的权限描述"，必须与 grants/denied 对得上。
