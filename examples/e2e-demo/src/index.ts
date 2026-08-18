import { SCENARIOS } from './scenarios.js';

export const PACKAGE_NAME = '@mandate/example-e2e';

/** 跑完五个剧本并打印通过报告；任一 check 失败即非零退出 */
export async function runDemo(log: (line: string) => void = console.log): Promise<boolean> {
  log('Mandate Engineering — 端到端剧本\n');
  let allPassed = true;

  for (const scenario of SCENARIOS) {
    const report = await scenario.run();
    const passed = report.checks.every((c) => c.ok);
    allPassed &&= passed;
    log(`${passed ? '✓' : '✗'} ${report.title}`);
    for (const c of report.checks) {
      log(`    ${c.ok ? '·' : '✗'} ${c.label}${c.detail === undefined ? '' : ` — ${c.detail}`}`);
    }
    log(`    ${report.events.length} 条 trace 事件\n`);
  }

  log(allPassed ? '五个剧本全部通过。' : '有剧本未通过，见上面的 ✗。');
  return allPassed;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ok = await runDemo();
  process.exit(ok ? 0 : 1);
}
