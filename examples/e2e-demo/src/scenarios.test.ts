import { describe, expect, test } from 'vitest';

import { runDemo } from './index.js';
import { SCENARIOS } from './scenarios.js';

describe('SPEC §5 的五个剧本', () => {
  test.each(SCENARIOS.map((s) => [s.id, s] as const))('%s', async (_id, scenario) => {
    const report = await scenario.run();
    const failed = report.checks.filter((c) => !c.ok).map((c) => c.label);
    expect(failed).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(0);
    expect(report.events.length).toBeGreaterThan(0);
  });

  test('剧本齐了五个，id 唯一', () => {
    expect(SCENARIOS).toHaveLength(5);
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(5);
  });

  test('demo 跑完返回通过，且输出里每个剧本都打了勾', async () => {
    const lines: string[] = [];
    const ok = await runDemo((line) => lines.push(line));
    expect(ok).toBe(true);
    for (const scenario of SCENARIOS) {
      expect(lines.some((l) => l.startsWith('✓') && l.includes(scenario.title))).toBe(true);
    }
    expect(lines.at(-1)).toContain('五个剧本全部通过');
  });
});
