import { createInterface } from 'node:readline';

import type { ExceptionRequest, HumanApprover, HumanDecision } from './types.js';

/** 测试用：固定答复 */
export function autoApprover(decision: HumanDecision): HumanApprover {
  return { decide: async () => ({ ...decision }) };
}

function render(request: ExceptionRequest): string {
  const caveats = request.scope.caveats.map((c) => JSON.stringify(c)).join(' ');
  return [
    '',
    '── 豁免申请 ──────────────────────────────',
    `被拒动作 : ${request.blockedAction}`,
    `申请理由 : ${request.justification}`,
    `申请范围 : ${request.scope.tool}（${Math.round(request.scope.ttlMs / 1000)} 秒内有效，只能用一次）`,
    `附带约束 : ${caveats === '' ? '无' : caveats}`,
    '批准? [y/N] ',
  ].join('\n');
}

/** CLI：把申请打给人看，从 stdin 读一行。看不懂或直接关掉都按拒绝处理 */
export function cliApprover(
  io: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
  } = {},
): HumanApprover {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stderr;

  return {
    decide: (request) =>
      new Promise<HumanDecision>((resolve) => {
        output.write(render(request));
        const rl = createInterface({ input });
        let settled = false;
        const finish = (decision: HumanDecision): void => {
          if (settled) return;
          settled = true;
          rl.close();
          resolve(decision);
        };
        rl.once('line', (line) => {
          const answer = line.trim().toLowerCase();
          finish(
            answer === 'y' || answer === 'yes'
              ? { decision: 'approve' }
              : { decision: 'deny', reason: `人工拒绝（输入 "${line.trim()}"）` },
          );
        });
        rl.once('close', () => finish({ decision: 'deny', reason: '审批通道关闭' }));
      }),
  };
}
