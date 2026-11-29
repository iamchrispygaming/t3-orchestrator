import { describe, expect, it } from 'vitest';
import { CodexStream } from '../src/server/codex-code.ts';

describe('Codex exec stream', () => {
  it('maps agent messages and tools, and attaches measured usage to the final result', () => {
    const stream = new CodexStream('run');
    expect(stream.push('{"type":"item.completed","item":{"type":"agent_message","text":"Investigating"}}'))
      .toEqual([{ type: 'text', text: 'Investigating' }]);
    expect(stream.push('{"type":"item.started","item":{"type":"command_execution","command":"git diff"}}'))
      .toEqual([{ type: 'tool', name: 'command_execution', detail: 'git diff' }]);
    stream.push(JSON.stringify({
      type: 'item.completed',
      item: { type: 'agent_message', text: '{"status":"done","reason":"Fixed","prBody":"Body","door":"two-way","blastRadius":"Local"}' },
    }));
    stream.push('{"type":"turn.completed","usage":{"input_tokens":90,"cached_input_tokens":20,"output_tokens":10,"reasoning_output_tokens":4}}');
    expect(stream.end({ code: 0, signal: null })).toEqual({
      kind: 'run', status: 'done', reason: 'Fixed', prBody: 'Body', door: 'two-way', blastRadius: 'Local',
      usage: { inputTokens: 90, outputTokens: 10 },
    });
    expect(stream.end({ code: 1, signal: null })).toMatchObject({
      kind: 'run', status: 'failed', usage: { inputTokens: 90, outputTokens: 10 },
    });
  });
});

it('recognizes an exhausted subscription reported in the exec error stream', () => {
  const stream = new CodexStream('run');
  stream.push('{"type":"error","message":"You have hit your usage limit. Try again later."}');
  expect(stream.quotaRejected('')).toBe(true);
});

it('refuses Codex when the Windows sandbox is missing or its probe fails', async () => {
  const { checkCodexSandbox } = await import('../src/server/codex-code.ts');
  const refused = { reason: expect.stringContaining('Codex Windows sandbox') };
  expect(checkCodexSandbox({ platform: 'linux', executable: () => 'codex.exe', setupReady: () => true }))
    .toEqual(refused);
  expect(checkCodexSandbox({ platform: 'win32', executable: () => 'codex.exe', setupReady: () => false }))
    .toEqual(refused);
  expect(checkCodexSandbox({ platform: 'win32', executable: () => 'codex.exe', setupReady: () => { throw new Error(); } }))
    .toEqual(refused);
  expect(checkCodexSandbox({ platform: 'win32', executable: () => undefined, setupReady: () => true }))
    .toEqual({ reason: expect.stringContaining('codex.exe') });
  expect(checkCodexSandbox({ platform: 'win32', executable: () => 'codex.exe', setupReady: () => true }))
    .toEqual({ command: 'codex.exe' });
});

it('uses all constrained quota windows and preserves the last reset', async () => {
  const { parseCodexQuota } = await import('../src/server/codex-code.ts');
  const snapshot = {
    primary: { usedPercent: 96, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 81, resetsAt: 1_800_010_000 },
  };
  expect(parseCodexQuota({ ordinaryUsageAllowed: true, rateLimits: snapshot })).toEqual({
    type: 'rate-limit', agent: 'codex', status: 'near-limit', utilization: 0.96,
    resetsAt: '2027-01-15T10:46:40.000Z',
  });
  expect(parseCodexQuota({ ordinaryUsageAllowed: false, rateLimits: { primary: null } }))
    .toMatchObject({ status: 'rejected' });
  expect(parseCodexQuota({ ordinaryUsageAllowed: null, rateLimits: { primary: null, secondary: null } }))
    .toBeUndefined();
  expect(parseCodexQuota({ rateLimits: { primary: null, secondary: { usedPercent: 41 } } }))
    .toMatchObject({ status: 'allowed', utilization: 0.41 });
});

it('uses only the Ticket and scratch writable roots and makes Reviews and the Planner read-only', async () => {
  const { buildCodexArgs } = await import('../src/server/codex-code.ts');
  const request = { tier: { agent: 'codex', model: 'gpt-5.4', effort: 'high' }, cwd: 'C:/target/work/1' } as const;
  const ticket = buildCodexArgs({ ...request, mode: 'run' }, 'C:/scratch/1', 'schema.json');
  expect(ticket).toEqual(expect.arrayContaining([
    '--json', '--output-schema', 'schema.json', '--sandbox', 'workspace-write',
    'windows.sandbox="elevated"', 'approval_policy="never"', 'model_reasoning_effort="high"',
    'sandbox_workspace_write.writable_roots=["C:/scratch/1"]',
    'sandbox_workspace_write.exclude_tmpdir_env_var=true', 'sandbox_workspace_write.exclude_slash_tmp=true',
  ]));
  for (const mode of ['review', 'plan'] as const) {
    const args = buildCodexArgs({ ...request, mode }, 'C:/scratch/1', 'schema.json');
    expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(args.some((argument) => argument.includes('writable_roots'))).toBe(false);
  }
});

it('keeps the subscription home while isolating credentials and write caches', async () => {
  const { buildCodexEnv } = await import('../src/server/codex-code.ts');
  const { join } = await import('node:path');
  const env = buildCodexEnv({
    Path: 'bin', OpenAI_API_KEY: 'secret', gh_token: 'secret',
    GIT_CONFIG_COUNT: '99', SSH_AUTH_SOCK: 'pipe', Temp: 'shared',
  }, 'scratch', 'subscription');
  expect(env).toMatchObject({
    Path: 'bin', CODEX_HOME: 'subscription',
    HOME: join('scratch', 'git'),
    TEMP: join('scratch', 'tmp'),
    XDG_CACHE_HOME: join('scratch', 'cache'),
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_NOSYSTEM: '1',
    NETRC: join('scratch', 'git', '.netrc'),
  });
  for (const key of ['OpenAI_API_KEY', 'gh_token', 'SSH_AUTH_SOCK', 'Temp']) expect(env).not.toHaveProperty(key);
  expect(env.GIT_CONFIG_COUNT).not.toBe('99');
});
