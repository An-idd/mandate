import { execa } from 'execa';

import type { VerifierResult, VerifierSpec } from './types.js';

/**
 * 在 worktree 根按顺序跑 verifier。退出码 0 为通过，超时单独成一态。
 * 任何异常路径（命令不存在、无法执行）都算 failed —— 跑不起来的门等于没有门。
 */
export async function runVerifier(
  spec: VerifierSpec,
  cwd: string,
  clock: () => number = () => Date.now(),
): Promise<VerifierResult> {
  const started = clock();
  const [bin, ...argv] = spec.cmd;
  if (bin === undefined) {
    // 空命令不是"没有门"，是一个跑不起来的门 —— 按失败处理
    return { name: spec.name, status: 'failed', exitCode: null, durationMs: clock() - started };
  }

  const result = await execa(bin, argv, {
    cwd,
    timeout: spec.timeoutMs,
    reject: false,
    all: true,
  });
  const durationMs = clock() - started;

  if (result.timedOut === true) {
    return { name: spec.name, status: 'timeout', exitCode: null, durationMs };
  }
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : null;
  return {
    name: spec.name,
    status: exitCode === 0 ? 'passed' : 'failed',
    exitCode,
    durationMs,
  };
}

/** 顺序执行，遇到第一个不通过就停——后面的门没有意义，也省时间 */
export async function runVerifiers(
  specs: readonly VerifierSpec[],
  cwd: string,
  onResult?: (result: VerifierResult) => void,
): Promise<VerifierResult[]> {
  const results: VerifierResult[] = [];
  for (const spec of specs) {
    const result = await runVerifier(spec, cwd);
    results.push(result);
    onResult?.(result);
    if (result.status !== 'passed') break;
  }
  return results;
}
