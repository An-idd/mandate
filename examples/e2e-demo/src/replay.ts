import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { diffLines, normalizeEvents } from './normalize.js';
import { SCENARIOS } from './scenarios.js';

export const FIXTURES_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

export interface ReplayResult {
  id: string;
  status: 'match' | 'diff' | 'missing' | 'written';
  diff: string[];
}

/** 重放五个剧本，把归一化后的 trace 与 fixtures/ 里的基线逐行 diff */
export async function replay(options: { update?: boolean } = {}): Promise<ReplayResult[]> {
  mkdirSync(FIXTURES_DIR, { recursive: true });
  const results: ReplayResult[] = [];

  for (const scenario of SCENARIOS) {
    const report = await scenario.run();
    const actual = normalizeEvents(report.events);
    const file = join(FIXTURES_DIR, `${scenario.id}.jsonl`);

    if (options.update === true) {
      writeFileSync(file, `${actual.join('\n')}\n`);
      results.push({ id: scenario.id, status: 'written', diff: [] });
      continue;
    }
    if (!existsSync(file)) {
      results.push({ id: scenario.id, status: 'missing', diff: [] });
      continue;
    }
    const expected = readFileSync(file, 'utf8').trim().split('\n');
    const diff = diffLines(expected, actual);
    results.push({ id: scenario.id, status: diff.length === 0 ? 'match' : 'diff', diff });
  }
  return results;
}

export async function runReplay(log: (line: string) => void = console.log): Promise<boolean> {
  const update = process.argv.includes('--update');
  const results = await replay({ update });
  let ok = true;

  for (const result of results) {
    if (result.status === 'match' || result.status === 'written') {
      log(`✓ ${result.id} (${result.status})`);
      continue;
    }
    ok = false;
    log(`✗ ${result.id} (${result.status})`);
    for (const line of result.diff) log(`    ${line}`);
  }
  log(
    ok
      ? '\ntrace 基线零 diff。'
      : '\ntrace 基线出现差异——先确认这是有意的行为变更，再用 --update 更新。',
  );
  return ok;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ok = await runReplay();
  process.exit(ok ? 0 : 1);
}
