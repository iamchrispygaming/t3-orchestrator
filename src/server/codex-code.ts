import { execFile, spawn } from 'node:child_process';
import { globSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { runResultSchema, type AgentRunner, type RunEvent, type RunMode, type RunRequest, type RunResult, type Usage } from './agent-runner.ts';
import { agentResultSchema, buildClaudeEnv, gitIdentity, reviewInstructions, type GitIdentity, type ProcessExit } from './claude-code.ts';

const git = promisify(execFile);

// Inherit only OS and executable discovery variables. The shared Git isolation
// also supplies the private home, netrc and package caches.
const WINDOWS_ENV = /^(path|pathext|systemroot|windir|comspec|systemdrive|programfiles(\(x86\))?|programw6432|programdata|commonprogramfiles(\(x86\))?|userprofile|localappdata|appdata|number_of_processors|processor_architecture|os)$/i;

export function buildCodexEnv(
  base: NodeJS.ProcessEnv, scratch: string, codexHome: string, identity?: GitIdentity, gitHome?: string,
) {
  const platformEnv = Object.fromEntries(Object.entries(base).filter(([key]) => WINDOWS_ENV.test(key)));
  const { CLAUDE_CONFIG_DIR: _claudeHome, ...env } = buildClaudeEnv(platformEnv, scratch, identity, undefined, gitHome);
  return { ...env, CODEX_HOME: codexHome, GH_CONFIG_DIR: join(scratch, 'gh') };
}

const CHATGPT_CONFIG = ['-c', 'forced_login_method="chatgpt"'];

export function buildCodexArgs(
  req: Pick<RunRequest, 'cwd' | 'mode' | 'tier' | 'resumeSessionId'>, scratch: string, schemaFile: string,
): string[] {
  return [
    'exec', '--ignore-user-config', '--ignore-rules', ...CHATGPT_CONFIG, '--json', '--output-schema', schemaFile,
    '--cd', req.cwd, '--model', req.tier.model,
    '-c', 'model_reasoning_effort=' + JSON.stringify(req.tier.effort),
    '-c', 'windows.sandbox="elevated"',
    '-c', 'approval_policy="never"',
    '-c', 'shell_environment_policy.ignore_default_excludes=true',
    '-c', 'shell_environment_policy.exclude=["CODEX_HOME"]',
    '-c', 'projects={' + JSON.stringify(req.cwd) + '={trust_level="untrusted"}}',
    '--sandbox', req.mode === 'run' ? 'workspace-write' : 'read-only',
    ...(req.mode === 'run' ? [
      '-c', 'sandbox_workspace_write.writable_roots=' + JSON.stringify([scratch]),
      '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
      '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
      '-c', 'sandbox_workspace_write.network_access=true',
    ] : []),
    ...(req.mode !== 'plan' ? ['--ephemeral'] : []),
    ...(req.mode === 'plan' && req.resumeSessionId ? ['resume', req.resumeSessionId] : []),
    '-',
  ];
}

export type CodexQuotaEvent = Extract<RunEvent, { type: 'rate-limit' }>;

export function parseCodexQuota(value: unknown): CodexQuotaEvent | undefined {
  const result = value as { ordinaryUsageAllowed?: boolean | null; rateLimits?: Record<string, unknown> } | undefined;
  const windows = [result?.rateLimits?.primary, result?.rateLimits?.secondary].flatMap((value) => {
    const window = value as { usedPercent?: unknown; resetsAt?: unknown } | null | undefined;
    const percent = window?.usedPercent;
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) return [];
    const reset = typeof window?.resetsAt === 'number' ? new Date(window.resetsAt * 1000) : undefined;
    return [{ percent, resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : undefined }];
  });
  const percent = Math.max(...windows.map((window) => window.percent));
  const rejected = result?.ordinaryUsageAllowed === false || percent >= 100;
  if (!rejected && windows.length === 0) return undefined;
  const limited = windows.filter((window) => window.percent >= 80);
  const resetsAt = limited.length && limited.every((window) => window.resetsAt)
    ? limited.map((window) => window.resetsAt!).sort().at(-1)
    : undefined;
  return {
    type: 'rate-limit', agent: 'codex',
    status: rejected ? 'rejected' : limited.length ? 'near-limit' : 'allowed',
    ...(windows.length > 0 && { utilization: percent / 100 }),
    ...(resetsAt && { resetsAt }),
  };
}

export function parseObject(raw: string): Record<string, unknown> | undefined {
  try {
    const json: unknown = JSON.parse(raw);
    if (json && typeof json === 'object' && !Array.isArray(json)) return json as Record<string, unknown>;
  } catch {
    // The CLI may emit non-JSON diagnostic lines.
  }
}

function tokens(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export class CodexStream {
  private lastMessage = '';
  private sessionId: unknown;
  private failure: string | undefined;
  private lastError: string | undefined;
  private completed = false;
  private usage: Usage = { inputTokens: 0, outputTokens: 0 };

  private readonly mode: RunMode;

  constructor(mode: RunMode) {
    this.mode = mode;
  }

  quotaRejected(stderr: string): boolean {
    return [this.failure, this.lastError, stderr].some(
      (message) => message && /you('ve| have) hit your usage limit/i.test(message),
    );
  }

  push(raw: string): RunEvent[] {
    const event = parseObject(raw);
    if (!event) return [];
    switch (event.type) {
      case 'thread.started':
        this.sessionId = event.thread_id;
        break;
      case 'turn.started':
        this.completed = false;
        this.lastMessage = '';
        break;
      case 'turn.completed': {
        const usage = event.usage as Record<string, unknown> | undefined;
        // Cached input and reasoning output are already included in these totals.
        this.usage.inputTokens += tokens(usage?.input_tokens);
        this.usage.outputTokens += tokens(usage?.output_tokens);
        this.completed = true;
        break;
      }
      case 'turn.failed': {
        const error = event.error as { message?: unknown } | undefined;
        this.failure = typeof error?.message === 'string' ? error.message : 'turn failed';
        break;
      }
      case 'error':
        if (typeof event.message === 'string') this.lastError = event.message;
        break;
      case 'item.started':
      case 'item.completed': {
        const item = event.item as Record<string, unknown> | undefined;
        if (item?.type === 'agent_message' && event.type === 'item.completed' && typeof item.text === 'string') {
          this.lastMessage = item.text;
          if (this.mode === 'plan' || parseObject(item.text)) return [];
          return [{ type: 'text', text: item.text }];
        }
        if (event.type === 'item.started' && item?.type === 'command_execution' && typeof item.command === 'string') {
          return [{ type: 'tool', name: 'command_execution', detail: item.command }];
        }
        if (event.type === 'item.completed' && item?.type === 'file_change' && Array.isArray(item.changes)) {
          const paths = item.changes.flatMap((change) => typeof change?.path === 'string' ? [change.path] : []);
          return [{ type: 'tool', name: 'file_change', detail: paths.join(', ') }];
        }
        break;
      }
    }
    return [];
  }

  end(exit: ProcessExit, stderr = ''): RunResult | undefined {
    if (exit.code === 0 && exit.signal === null && this.completed && !this.failure) {
      const result = runResultSchema.safeParse({
        ...parseObject(this.lastMessage),
        ...(this.mode === 'plan' && { sessionId: this.sessionId }),
        kind: this.mode,
        usage: this.usage,
      });
      if (result.success) return result.data;
    }
    const detail = this.failure || this.lastError || stderr.trim() || (exit.signal ?? 'exit code ' + String(exit.code));
    const reason = 'Codex ended without a successful structured result: ' + detail;
    if (this.mode === 'plan') return undefined;
    if (this.mode === 'review') {
      return { kind: 'review', verdict: 'unclear', findings: reason, door: 'unclear', usage: this.usage };
    }
    return { kind: 'run', status: 'failed', reason, prBody: '', door: 'unclear', blastRadius: '', usage: this.usage };
  }
}

export type CodexSandboxPort = {
  platform: string;
  executable(): string | undefined;
  setupReady(): boolean;
};

export function checkCodexSandbox(port: CodexSandboxPort): { command: string } | { reason: string } {
  const reason = 'Codex Windows sandbox is unavailable. On Windows, run codex sandbox setup --elevated --current-user and restart the Orchestrator.';
  if (port.platform !== 'win32') return { reason };
  try {
    const command = port.executable();
    if (!command) return { reason: 'Codex executable (codex.exe) was not found. Install the Windows CLI or set T3O_CODEX_EXE.' };
    if (port.setupReady()) return { command };
  } catch {
    // Unreadable setup artifacts are an unavailable sandbox.
  }
  return { reason };
}

function fileExists(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

function pathDirectories(env: NodeJS.ProcessEnv): string[] {
  return (envValue(env, 'PATH') ?? '').split(delimiter).map((entry) => entry.replace(/^"(.*)"$/, '$1')).filter(isAbsolute);
}

function findCodexExe(env: NodeJS.ProcessEnv): string | undefined {
  const override = envValue(env, 'T3O_CODEX_EXE');
  if (override) {
    return isAbsolute(override) && /\.exe$/i.test(override) && fileExists(override) ? override : undefined;
  }
  const npm = envValue(env, 'APPDATA');
  const paths = [...pathDirectories(env), ...(npm && isAbsolute(npm) ? [join(npm, 'npm')] : [])];
  for (const dir of paths) {
    const native = join(dir, 'codex.exe');
    if (fileExists(native)) return native;
    // The npm launcher is a .cmd file. Resolve its bundled executable without a shell.
    if (!fileExists(join(dir, 'codex.cmd'))) continue;
    const packageDir = join(dir, 'node_modules', '@openai', 'codex');
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const pattern = 'vendor/*/bin/codex.exe';
    for (const root of [join(packageDir, 'node_modules', '@openai', 'codex-win32-' + arch), packageDir]) {
      const exe = globSync(pattern, { cwd: root })[0];
      if (exe) return join(root, exe);
    }
  }
}

export function discoverCodex(env: NodeJS.ProcessEnv): CodexCodeRunner | { reason: string } {
  const home = resolve(envValue(env, 'CODEX_HOME') || join(homedir(), '.codex'));
  const available = checkCodexSandbox({
    platform: process.platform,
    executable: () => findCodexExe(env),
    setupReady: () => {
      const marker = parseObject(readFileSync(join(home, '.sandbox', 'setup_marker.json'), 'utf8'));
      // The current Codex elevated sandbox uses setup version 5. Check both
      // artifacts without reading or copying the sandbox account credentials.
      return marker?.version === 5 && fileExists(join(home, '.sandbox-secrets', 'sandbox_users.json'));
    },
  });
  return 'command' in available ? new CodexCodeRunner(available.command, home, env) : available;
}

const RUN_INSTRUCTIONS =
  'Work this Ticket in the current worktree. Write only here or under TEMP. Leave Git metadata and publication to the Orchestrator, which commits the worktree changes when you report done. Never use gh or push. Nobody will answer questions.';
const READ_INSTRUCTIONS =
  'Inspect the checkout in read-only mode. Do not edit files, commit, push or use gh.';

export class CodexCodeRunner implements AgentRunner {
  readonly agents = ['codex'] as const;
  private readonly command: string;
  private readonly home: string;
  private readonly baseEnv: NodeJS.ProcessEnv;

  constructor(command: string, home: string, env: NodeJS.ProcessEnv) {
    this.command = command;
    this.home = home;
    this.baseEnv = env;
  }

  async *start(req: RunRequest): AsyncIterable<RunEvent> {
    const stop = AbortSignal.any([req.signal, AbortSignal.timeout(req.timeoutMs)]);
    stop.throwIfAborted();
    const scratch = resolve(req.scratchDir);
    const gitExe = pathDirectories(this.baseEnv).map((dir) => join(dir, 'git.exe')).find(fileExists);
    if (req.mode !== 'plan' && !gitExe) throw new Error('Codex requires git.exe on PATH');
    await mkdir(scratch, { recursive: true });
    const files = await mkdtemp(join(scratch, 'codex-'));
    const identity = req.mode === 'run' ? await gitIdentity(req.cwd, this.baseEnv, gitExe) : undefined;
    const env = buildCodexEnv(this.baseEnv, scratch, this.home, identity, files);
    const schemaFile = join(files, 'result.schema.json');
    const schema = agentResultSchema(req.resultSchema);
    if (req.mode === 'plan') {
      // The thread ID comes from thread.started.
      const { sessionId: _sessionId, ...properties } = schema.properties as Record<string, unknown>;
      schema.properties = properties;
      schema.required = (schema.required as string[]).filter((key) => key !== 'sessionId');
    }
    await Promise.all([
      mkdir(env.TEMP, { recursive: true }),
      mkdir(env.XDG_CACHE_HOME, { recursive: true }),
      writeFile(env.GIT_CONFIG_GLOBAL, '', { flag: 'wx' }),
      writeFile(env.NETRC, '', { flag: 'wx' }),
      writeFile(schemaFile, JSON.stringify(schema), { flag: 'wx' }),
    ]);
    const instructions = req.mode === 'review' ? await reviewInstructions(req, env, stop, gitExe) : req.instructions;
    stop.throwIfAborted();
    const child = spawn(this.command, buildCodexArgs({ ...req, cwd: resolve(req.cwd) }, scratch, schemaFile), {
      cwd: req.cwd, env, windowsHide: true, signal: stop, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise<ProcessExit>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    void exited.catch(() => {}); // The stream may outlive a spawn error.
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4_000);
    });
    child.stdin.on('error', () => {}); // Exit and stderr report an early crash.
    const rules = req.mode === 'run' ? RUN_INSTRUCTIONS : READ_INSTRUCTIONS;
    child.stdin.end(rules + '\n\n' + instructions);

    const stream = new CodexStream(req.mode);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    try {
      for await (const line of lines) yield* stream.push(line);
      const exit = await exited;
      stop.throwIfAborted();
      if (stream.quotaRejected(stderr)) yield { type: 'rate-limit', agent: 'codex', status: 'rejected' };
      const result = stream.end(exit, stderr);
      if (result?.kind === 'run' && result.status === 'done') await commitWorktree(gitExe!, req.cwd, env, stop);
      if (result) yield { type: 'result', result };
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited.catch(() => {});
    }
  }

  async readQuota(scratch: string, signal: AbortSignal): Promise<CodexQuotaEvent | undefined> {
    const env = buildCodexEnv(this.baseEnv, scratch, this.home);
    await mkdir(env.TEMP, { recursive: true });
    const child = spawn(this.command, [...CHATGPT_CONFIG, 'app-server', '--listen', 'stdio://'], {
      cwd: scratch, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    child.on('error', () => lines.close());
    child.stdin.on('error', () => lines.close());
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 't3_orchestrator', version: '0.1.0' } } });
    try {
      for await (const line of lines) {
        const response = parseObject(line);
        if (response?.id === 1) {
          if (!response.result) return undefined;
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        }
        if (response?.id === 2) return parseCodexQuota(response.result);
      }
    } finally {
      lines.close();
      child.kill();
      await closed;
    }
  }
}

// The Windows sandbox deliberately keeps .git and the linked metadata read-only.
// Stage only after a successful Run, using fixed arguments and disabling hooks.
async function commitWorktree(command: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  // The Agent could have modified its scratch Git config. Host Git never loads it.
  const commitEnv = { ...env, GIT_CONFIG_GLOBAL: 'NUL' };
  const run = (...args: string[]) => git(command, ['-c', 'core.hooksPath=NUL', ...args], {
    cwd, env: commitEnv, windowsHide: true,
  });
  await run('add', '--all', '--', '.');
  const changes = await run('diff', '--cached', '--name-only', '--no-ext-diff', '--no-textconv');
  if (changes.stdout.trim()) await run('commit', '--no-gpg-sign', '-m', 'Implement Ticket changes');
}
