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
