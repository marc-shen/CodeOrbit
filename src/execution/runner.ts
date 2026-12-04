import { fork } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { childEnvironment, workerConfig, type Config } from '../config/index.js';
import type { Agent, AgentEvent, Run, Runtime } from '../core/types.js';
import { deferred, id } from '../core/util.js';
import { processIdentity, signalGroup } from './process.js';
import { appendLog } from './log.js';
import { taskBridge } from '../tasks/capability.js';

export interface ExecutionHandle {
  runtime: Runtime;
  begin(): void;
  cancel(): void;
  answer(nativeId: string, choice: string): void;
  detach?(): void;
  exited: Promise<{code: number | null; signal: NodeJS.Signals | null; detached?: boolean}>;
}
export interface Executor {
  prepare(run: Run, agent: Agent | undefined, emit: (event: AgentEvent) => void): Promise<ExecutionHandle>;
}

export class ProcessExecutor implements Executor {
  constructor(private config: Config) {}
  async prepare(run: Run, agent: Agent | undefined, emit: (event: AgentEvent) => void): Promise<ExecutionHandle> {
    const runtimeId = id();
    const directory = join(this.config.dataDir, 'runs', run.id);
    mkdirSync(directory, {recursive: true, mode: 0o700});
    const worker = new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url);
    const child = fork(worker, [runtimeId, directory], {detached: true, env: childEnvironment(), stdio: ['ignore', 'pipe', 'pipe', 'ipc']});
    const ready = deferred<void>();
    const exited = deferred<{code: number | null; signal: NodeJS.Signals | null}>();
    let cancelTimer: NodeJS.Timeout | undefined;
    const readyTimer = setTimeout(() => { if (child.pid) signalGroup(child.pid, 'SIGKILL'); ready.reject(new Error('工作进程准备超时。')); }, 30000);
    child.on('message', (message: {type: string; event?: AgentEvent}) => {
      if (message.type === 'ready') ready.resolve();
      if (message.type === 'event' && message.event) emit(message.event);
    });
    const log = (chunk: Buffer): void => { appendLog(join(directory, 'worker.log'), chunk, this.config.maxLogBytes); };
    child.stdout?.on('data', log);
    child.stderr?.on('data', log);
    child.once('error', error => { ready.reject(error); exited.resolve({code: 1, signal: null}); });
    child.once('exit', (code, signal) => {
      // The worker owns this process group; clean up descendants even after a crash.
      if (child.pid) signalGroup(child.pid, 'SIGKILL');
      clearTimeout(readyTimer);
      clearTimeout(cancelTimer);
      ready.reject(new Error(`工作进程提前退出 (${code ?? signal})`));
      exited.resolve({code, signal});
    });
    await ready.promise;
    clearTimeout(readyTimer);
    const identity = child.pid ? await processIdentity(child.pid) : undefined;
    if (!child.pid || !identity) {
      if (child.pid) signalGroup(child.pid, 'SIGKILL');
      await exited.promise;
      throw new Error('无法确认工作进程身份。');
    }
    const send = (message: unknown): void => {
      if (child.connected) child.send(message as object, error => { if (error && child.pid) signalGroup(child.pid, 'SIGTERM'); });
    };
    return {
      runtime: {id: runtimeId, runId: run.id, pid: child.pid, identity, directory, state: 'active'},
      begin: () => send({type: 'start', run, backend: agent?.backend, config: workerConfig(this.config), taskBridge: agent?.backend === 'codex' ? taskBridge(this.config.dataDir, run) : undefined}),
      cancel: () => {
        send({type: 'cancel'});
        cancelTimer ??= setTimeout(() => { if (child.pid && child.exitCode === null && !child.signalCode) signalGroup(child.pid, 'SIGKILL'); }, this.config.cancelGraceMs);
      },
      answer: (nativeId, choice) => send({type: 'permission', nativeId, choice}),
      exited: exited.promise,
    };
  }
}
