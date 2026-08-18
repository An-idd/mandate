import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { diffLines, normalizeEvents } from './normalize.js';
import { FIXTURES_DIR, replay } from './replay.js';
import { SCENARIOS, recoveryFlow } from './scenarios.js';

function fixture(id: string): string[] {
  return readFileSync(join(FIXTURES_DIR, `${id}.jsonl`), 'utf8')
    .trim()
    .split('\n');
}

describe('trace 重放回归门', () => {
  test('无改动时零 diff', async () => {
    const results = await replay();
    expect(results.map((r) => [r.id, r.status])).toEqual(SCENARIOS.map((s) => [s.id, 'match']));
  });

  test('归一化后同一剧本两次跑出的 trace 完全一致', async () => {
    const a = normalizeEvents((await recoveryFlow.run()).events);
    const b = normalizeEvents((await recoveryFlow.run()).events);
    expect(a).toEqual(b);
  });

  test('改一条 caveat 的限额就能被 diff 捕获', async () => {
    const tightened = readFileSync(
      new URL('../../../policies/demo.yaml', import.meta.url),
      'utf8',
    ).replace('{ kind: max_calls, value: 3 }', '{ kind: max_calls, value: 1 }');
    const report = await recoveryFlow.run({ policySource: tightened });
    const diff = diffLines(fixture('recovery-flow'), normalizeEvents(report.events));
    expect(diff.length).toBeGreaterThan(0);
    expect(diff.join('\n')).toContain('blocked');
  });

  test('改一条 caveat 的路径前缀同样被捕获', async () => {
    const tightened = readFileSync(
      new URL('../../../policies/demo.yaml', import.meta.url),
      'utf8',
    ).replaceAll("'{workspace}/src'", "'{workspace}/other'");
    const report = await SCENARIOS[0]!.run({ policySource: tightened });
    const diff = diffLines(fixture('happy-path'), normalizeEvents(report.events));
    expect(diff.length).toBeGreaterThan(0);
  });

  test('jti 被换成稳定别名，原始 uuid 不进基线', () => {
    for (const scenario of SCENARIOS) {
      const raw = fixture(scenario.id).join('\n');
      expect(raw).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}/);
      expect(raw).toContain('jti#1');
    }
  });

  test('ts 与 digest 不进基线（否则每次都 diff）', () => {
    for (const scenario of SCENARIOS) {
      const raw = fixture(scenario.id).join('\n');
      expect(raw).not.toContain('"ts"');
      expect(raw).not.toContain('argsDigest');
      expect(raw).not.toContain('resultDigest');
      expect(raw).not.toContain('durationMs');
    }
  });

  test('diffLines 对长度不同的序列也报得出来', () => {
    expect(diffLines(['a', 'b'], ['a'])).toEqual(['- [1] b']);
    expect(diffLines(['a'], ['a', 'c'])).toEqual(['+ [1] c']);
  });
});
