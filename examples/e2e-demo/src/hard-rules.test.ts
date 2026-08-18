import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** 只有 gateway 允许接触真实密钥（Hard rule #1） */
const AGENT_SIDE = [
  'packages/core/src',
  'packages/workspace/src',
  'packages/compiler/src',
  'examples/e2e-demo/src',
];

const SECRET_ENV = /process\.env(\.\w+|\[['"][^'"]+['"]\])?/;

function sources(dir: string): Array<{ file: string; text: string }> {
  return readdirSync(join(ROOT, dir))
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ file: `${dir}/${f}`, text: readFileSync(join(ROOT, dir, f), 'utf8') }));
}

describe('Hard rule #1：零密钥', () => {
  test.each(AGENT_SIDE)('%s 里没有任何 process.env 读取', (dir) => {
    const offenders = sources(dir)
      .filter(({ file }) => !file.includes('.test.'))
      .filter(({ text }) => SECRET_ENV.test(text))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  test('全仓库出现的密钥字面量都带 TEST_ 前缀', () => {
    const offenders: string[] = [];
    for (const dir of [...AGENT_SIDE, 'packages/gateway/src']) {
      for (const { file, text } of sources(dir)) {
        for (const match of text.matchAll(/Buffer\.from\(\s*'([^']*)'/g)) {
          const literal = match[1] ?? '';
          if (!literal.startsWith('TEST_')) offenders.push(`${file}: ${literal}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('扫描确实读到了源码（防止路径写错导致空断言恒真）', () => {
    for (const dir of AGENT_SIDE) {
      expect(sources(dir).length).toBeGreaterThan(0);
    }
  });
});
