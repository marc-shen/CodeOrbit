import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../src/store/store.js';
import { Service } from '../src/core/service.js';
import type { Config } from '../src/config/index.js';
import type { Adapter, Agent, AgentEvent, Run } from '../src/core/types.js';
import type { Executor, ExecutionHandle } from '../src/execution/runner.js';
import { deferred, id, sleep } from '../src/core/util.js';

export async function until(check: () => unknown | Promise<unknown>, timeout = 5000): Promise<void> {
  const end = Date.now() + timeout;
  while (!await check()) { if (Date.now() > end) throw new Error('Condition timed out'); await sleep(10); }
}

export class FakeAdapter implements Adapter {
  sessions = new Map<string, string>();
  createGate?: Promise<void>;
  async create(cwd: string) { await this.createGate; const key = id(); this.sessions.set(key, cwd); return key; }
  async resume(cwd: string, key: string) { if (this.sessions.get(key) !== cwd) throw new Error('Wrong directory'); }
  async list(cwd: string) { return {sessions: [...this.sessions].filter(([, p]) => p === cwd).map(([id]) => ({id, cwd, title: id, updatedAt: Date.now()}))}; }
  async run() {}
  async close() {}
  async models() { return {models: [{id: 'model-a', name: 'Model A', efforts: ['low', 'high']}, {id: 'model-b', name: 'Model B', efforts: ['medium']}], defaults: {model: 'model-a', effort: 'low'}}; }
  async commands() { return [{name: 'compact', description: 'Compact'}, {name: 'rename', description: 'Rename', acceptsArguments: true}]; }
  async inspect() { return {quota: {windows: [], observedAt: Date.now(), note: 'fixture quota unavailable'}}; }
}

export class FakeExecutor implements Executor {
  jobs = new Map<string, {emit: (e: AgentEvent) => void; finish: (status?: 'succeeded' | 'failed' | 'cancelled') => void; crash: () => void; begun: boolean; cancelled: boolean; answers: string[]}>();
  gate?: Promise<void>;
  async prepare(run: Run, _agent: Agent | undefined, emit: (e: AgentEvent) => void): Promise<ExecutionHandle> {
    await this.gate;
    const exited = deferred<{code: number | null; signal: NodeJS.Signals | null}>();
    const job = {emit, begun: false, cancelled: false, answers: [] as string[],
      finish: (status: 'succeeded' | 'failed' | 'cancelled' = 'succeeded') => { emit({type: 'done', status}); exited.resolve({code: 0, signal: null}); },
      crash: () => exited.resolve({code: null, signal: 'SIGKILL'}),
    };
    this.jobs.set(run.id, job);
    return {runtime: {id: id(), runId: run.id, pid: 99999999, identity: 'fixture', directory: '/unused', state: 'active'},
      begin: () => { job.begun = true; if (job.cancelled) job.finish('cancelled'); else emit({type: 'started', id: 'turn:' + run.id}); },
      cancel: () => { job.cancelled = true; if (job.begun) job.finish('cancelled'); },
      answer: (nativeId, choice) => job.answers.push(nativeId + ':' + choice), exited: exited.promise};
  }
}

export function fixture(real = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codeorbit-test-')));
  const path = join(root, '项目 with spaces'); mkdirSync(path);
  const other = join(root, 'other'); mkdirSync(other);
  const config: Config = {role: 'gateway', dataDir: root, discord: {enabled: false, guildIds: ['guild'], allowedUserIds: ['owner']}, maxConcurrentRuns: 4, parallelLimit: 2, shell: '/bin/sh', cancelGraceMs: 400, maxOutputChars: 200000, maxLogBytes: 16 * 1024 * 1024, logRetentionDays: 14,
    codex: {command: 'codex', args: [], config: {}}, opencode: {command: 'opencode', args: []}, claude: {command: 'claude', permissionMode: 'default'}};
  const store = new Store(join(root, 'state.sqlite'));
  const adapter = new FakeAdapter(); const executor = new FakeExecutor();
  const service = new Service(config, store, real ? undefined : executor, () => adapter);
  return {root, path, other, config, store, adapter, executor, service,
    async close() { await service.close(); store.close(); rmSync(root, {recursive: true, force: true}); }};
}

export const fakeCodex = resolve('tests/fixtures/codex.mjs');
