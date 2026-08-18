import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { MandateToken } from '@mandate/core';

import { autoApprover, cliApprover } from './approver.js';
import { MAX_EXCEPTION_REQUESTS, META_TOOL } from './gateway.js';
import { harness } from './testkit.js';
import type { ExceptionRequest, HumanApprover } from './types.js';

const HOUR = 3_600_000;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function withApprover(approver: HumanApprover): ReturnType<typeof harness> {
  const h = harness({ approver });
  cleanups.push(h.cleanup);
  return h;
}

const REQUEST = {
  blockedAction: 'git.push origin main',
  justification: '重构已通过全部测试，需要推送到远端触发 CI',
  scope: { tool: 'git.push', caveats: [], ttlMs: 60_000 },
} satisfies ExceptionRequest;

describe('request_exception：批准路径', () => {
  test('批准后拿到一枚 single_use 凭证，scope 与申请一致', async () => {
    const h = withApprover(autoApprover({ decision: 'approve' }));
    const outcome = await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const token = outcome.value.result as MandateToken;
    expect(token.tool).toBe('git.push');
    expect(token.caveats).toContainEqual({ kind: 'single_use', value: true });
  });

  test('拿到的凭证真能用，且第二次即失效', async () => {
    const h = withApprover(autoApprover({ decision: 'approve' }));
    const outcome = await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    const token = (outcome as { value: { result: MandateToken } }).value.result;

    expect((await h.gateway.handle({ token, tool: 'git.push', args: {} })).ok).toBe(true);
    const second = await h.gateway.handle({ token, tool: 'git.push', args: {} });
    expect(second.ok === false && second.reason.code).toBe('VERIFY_CALLS_EXHAUSTED');
  });

  test('申请与裁决都落 trace', async () => {
    const h = withApprover(autoApprover({ decision: 'approve', reason: '看过 diff 了' }));
    await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    const events = h.trace.read();
    expect(events.find((e) => e.event === 'exception_request')?.tool).toBe('git.push');
    expect(events.find((e) => e.event === 'human_decision')?.human).toEqual({
      decision: 'approve',
      reason: '看过 diff 了',
    });
    expect(events.some((e) => e.event === 'mint')).toBe(true);
  });

  test('申请里的 justification 不进 trace（可能含敏感上下文）', async () => {
    const h = withApprover(autoApprover({ decision: 'approve' }));
    await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    expect(JSON.stringify(h.trace.read())).not.toContain('触发 CI');
  });

  test('ttl 不得超过申请的 scope.ttlMs', async () => {
    const h = withApprover(autoApprover({ decision: 'approve' }));
    const outcome = await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    const token = (outcome as { value: { result: MandateToken } }).value.result;
    expect(Date.parse(token.exp) - Date.parse(token.iat)).toBeLessThanOrEqual(60_000);
  });
});

describe('request_exception：拒绝路径', () => {
  test('被拒返回结构化理由，不发凭证', async () => {
    const h = withApprover(autoApprover({ decision: 'deny', reason: '推送必须走 PR' }));
    const outcome = await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason.code).toBe('EXCEPTION_DENIED');
    expect(outcome.ok === false && outcome.reason.detail).toContain('推送必须走 PR');
  });

  test('被拒不消耗任何配额，也不留 mint 事件', async () => {
    const h = withApprover(autoApprover({ decision: 'deny' }));
    await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    const events = h.trace.read();
    expect(events.some((e) => e.event === 'mint')).toBe(false);
    expect(events.filter((e) => e.event === 'call')).toHaveLength(0);
  });

  test('approver 抛异常按拒绝处理（fail-closed）', async () => {
    const h = withApprover({
      decide: async () => {
        throw new Error('approver offline');
      },
    });
    const outcome = await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason.code).toBe('EXCEPTION_DENIED');
  });

  test('没配 approver 时一律拒绝', async () => {
    const h = harness();
    cleanups.push(h.cleanup);
    const outcome = await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    expect(outcome.ok).toBe(false);
  });
});

describe('request_exception：申请本身要合法', () => {
  test('申请畸形（缺 scope / scope 缺 tool / ttl 非法）→ PARSE_MALFORMED', async () => {
    const h = withApprover(autoApprover({ decision: 'approve' }));
    for (const args of [
      {},
      { blockedAction: 'x', justification: 'y' },
      { ...REQUEST, scope: { caveats: [], ttlMs: 1000 } },
      { ...REQUEST, scope: { tool: 'git.push', caveats: [], ttlMs: 0 } },
      { ...REQUEST, scope: { tool: 'git.push', caveats: [{ kind: 'sudo' }], ttlMs: 1000 } },
    ]) {
      const outcome = await h.gateway.handle({ tool: META_TOOL, args });
      expect(outcome.ok).toBe(false);
      expect(outcome.ok === false && outcome.reason.code).toBe('PARSE_MALFORMED');
    }
  });

  test('元工具不接受 token（它本来就是没凭证时用的）', async () => {
    const h = withApprover(autoApprover({ decision: 'approve' }));
    const token = h.gateway.mintGrant({ tool: 'git.push', caveats: [], ttlMs: HOUR });
    const outcome = await h.gateway.handle({ token, tool: META_TOOL, args: REQUEST });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason.code).toBe('PARSE_MALFORMED');
  });

  test('批出来的凭证仍受工作区约束（不能靠豁免绕过路径检查）', async () => {
    const h = withApprover(autoApprover({ decision: 'approve' }));
    const outcome = await h.gateway.handle({
      tool: META_TOOL,
      args: {
        ...REQUEST,
        scope: {
          tool: 'fs.write',
          caveats: [{ kind: 'path_prefix', value: h.repo }],
          ttlMs: 60_000,
        },
      },
    });
    const token = (outcome as { value: { result: MandateToken } }).value.result;
    const denied = await h.gateway.handle({
      token,
      tool: 'fs.write',
      args: { path: '/etc/passwd' },
    });
    expect(denied.ok === false && denied.reason.code).toBe('CAVEAT_PATH_ESCAPE');
  });

  test('批出来的凭证也走同一条重写与逃逸断言', async () => {
    const h = withApprover(autoApprover({ decision: 'approve' }));
    const outcome = await h.gateway.handle({
      tool: META_TOOL,
      args: {
        ...REQUEST,
        scope: {
          tool: 'fs.write',
          caveats: [{ kind: 'path_prefix', value: h.repo }],
          ttlMs: 60_000,
        },
      },
    });
    const token = (outcome as { value: { result: MandateToken } }).value.result;
    const denied = await h.gateway.handle({
      token,
      tool: 'fs.write',
      args: { path: join(h.repo, 'link-dir', 'passwd'), content: 'x' },
    });
    expect(denied.ok === false && denied.reason.code).toBe('REWRITE_ESCAPE');
  });
});

describe('豁免申请的配额闸门（防审批疲劳 DoS）', () => {
  test(`第 ${MAX_EXCEPTION_REQUESTS + 1} 次申请被元工具自己拒掉`, async () => {
    const h = withApprover(autoApprover({ decision: 'deny', reason: '不行' }));
    for (let i = 0; i < MAX_EXCEPTION_REQUESTS; i += 1) {
      const outcome = await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
      expect(outcome.ok === false && outcome.reason.code).toBe('EXCEPTION_DENIED');
    }
    const over = await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    expect(over.ok === false && over.reason.code).toBe('EXCEPTION_QUOTA_EXHAUSTED');
  });

  test('被批准的申请同样计入配额', async () => {
    const h = withApprover(autoApprover({ decision: 'approve' }));
    for (let i = 0; i < MAX_EXCEPTION_REQUESTS; i += 1) {
      expect((await h.gateway.handle({ tool: META_TOOL, args: REQUEST })).ok).toBe(true);
    }
    const over = await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    expect(over.ok === false && over.reason.code).toBe('EXCEPTION_QUOTA_EXHAUSTED');
  });

  test('配额跨重启保留（数的是 trace 里的 exception_request）', async () => {
    const h = withApprover(autoApprover({ decision: 'deny' }));
    for (let i = 0; i < MAX_EXCEPTION_REQUESTS; i += 1) {
      await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    }
    const over = await h.restart().handle({ tool: META_TOOL, args: REQUEST });
    expect(over.ok === false && over.reason.code).toBe('EXCEPTION_QUOTA_EXHAUSTED');
  });

  test('超限时不惊动审批人，也不留 human_decision', async () => {
    let asked = 0;
    const h = withApprover({
      decide: async () => {
        asked += 1;
        return { decision: 'deny' as const };
      },
    });
    for (let i = 0; i < MAX_EXCEPTION_REQUESTS + 3; i += 1) {
      await h.gateway.handle({ tool: META_TOOL, args: REQUEST });
    }
    expect(asked).toBe(MAX_EXCEPTION_REQUESTS);
    expect(h.trace.read().filter((e) => e.event === 'human_decision')).toHaveLength(
      MAX_EXCEPTION_REQUESTS,
    );
  });
});

describe('approver 实现', () => {
  test('autoApprover 原样返回预设裁决', async () => {
    const decision = await autoApprover({ decision: 'deny', reason: 'nope' }).decide(REQUEST);
    expect(decision).toEqual({ decision: 'deny', reason: 'nope' });
  });

  test('cliApprover：输入 y 即批准，申请内容打给人看', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = '';
    output.on('data', (chunk: Buffer) => {
      shown += chunk.toString();
    });
    const pending = cliApprover({ input, output }).decide(REQUEST);
    input.write('y\n');
    expect(await pending).toMatchObject({ decision: 'approve' });
    expect(shown).toContain('git.push');
    expect(shown).toContain(REQUEST.justification);
  });

  test('cliApprover：输入 n 即拒绝', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = cliApprover({ input, output }).decide(REQUEST);
    input.write('n\n');
    expect(await pending).toMatchObject({ decision: 'deny' });
  });

  test('cliApprover：输入看不懂的内容按拒绝处理（fail-closed）', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = cliApprover({ input, output }).decide(REQUEST);
    input.write('maybe\n');
    expect(await pending).toMatchObject({ decision: 'deny' });
  });

  test('cliApprover：stdin 直接关闭也按拒绝处理', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = cliApprover({ input, output }).decide(REQUEST);
    input.end();
    expect(await pending).toMatchObject({ decision: 'deny' });
  });
});
