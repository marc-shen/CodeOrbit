import { join } from 'node:path';
import type { Config } from '../config/index.js';
import type { Agent, AgentEvent, Run, RemoteSnapshot } from '../core/types.js';
import { finishedStates } from '../core/types.js';
import type { Store } from '../store/store.js';
import type { ExecutionHandle, Executor } from '../execution/runner.js';
import { ProcessExecutor } from '../execution/runner.js';
import { deferred, id, sleep, errorMessage } from '../core/util.js';
import type { HostRegistry } from './registry.js';
import { RemoteError } from './ssh.js';

export class HostExecutor implements Executor {
  private local: ProcessExecutor;
  constructor(private config: Config, private hosts: HostRegistry, private store: Store) { this.local = new ProcessExecutor(config); }
  async prepare(run: Run, agent: Agent | undefined, emit: (event: AgentEvent) => void): Promise<ExecutionHandle> {
    if (!run.hostId || run.hostId === 'local') return this.local.prepare(run, agent, emit);
    const host = this.hosts.get(run.hostId);
    const project = this.store.get('projects', run.projectId)!;
    const exited = deferred<{code: number | null; signal: NodeJS.Signals | null; detached?: boolean}>();
    let cancelled = run.state === 'cancelling', detached = false, begun = false;
    const loop = async (): Promise<void> => {
      let accepted = false, previous = '', connectionError = '';
      while (!detached) {
        try {
          if (!accepted && (run.deliverFiles || run.kind === 'file')) await this.hosts.requireFileTransfer(host.id);
          if (!accepted && run.permissionMode) await this.hosts.requirePermissionMode(host.id, run.permissionMode);
          const snapshot = await this.hosts.call<RemoteSnapshot>(host.id, 'node.sync', {
            runId: run.id, ...(accepted ? {} : {run, agent, concurrency: project.concurrency, limit: project.limit}),
            cancel: cancelled || this.store.get('runs', run.id)?.state === 'cancelling',
            answers: this.store.all('permissions').filter(p => p.runId === run.id && p.state === 'answered').map(p => ({nativeId: p.nativeId, choice: p.answer})),
          });
          if (detached) break;
          const reconnected = Boolean(connectionError);
          accepted = true; connectionError = '';
          const serialized = JSON.stringify(snapshot);
          if (serialized !== previous || reconnected) { emit({type: 'remote', snapshot}); previous = serialized; }
          if (finishedStates.has(snapshot.run.state) && !snapshot.run.holdsSlot) { exited.resolve({code: 0, signal: null}); return; }
        } catch (error) {
          if (detached) break;
          // A definitive validation rejection before acceptance did not run work.
          if (!accepted && error instanceof RemoteError && error.notSubmitted) {
            emit({type: 'remote', snapshot: {run: {...run, state: 'failed', holdsSlot: false, error: errorMessage(error), finishedAt: Date.now()}, permissions: []}});
            exited.resolve({code: 1, signal: null}); return;
          }
          const message = `主机 ${host.id} 暂时不可达，正在重连并查询原任务；不会转到其他机器执行。${errorMessage(error)}`;
          if (message !== connectionError) { emit({type: 'tool', text: message}); connectionError = message; }
          await sleep(1500);
        }
        await sleep(600);
      }
      exited.resolve({code: null, signal: null, detached: true});
    };
    return {
      runtime: {id: id(), runId: run.id, hostId: host.id, pid: 0, identity: host.workerId, directory: join(this.config.dataDir, 'runs', run.id), state: 'active'},
      begin: () => { if (!begun) { begun = true; void loop().catch(error => { emit({type: 'tool', text: errorMessage(error)}); exited.resolve({code: 1, signal: null}); }); } },
      cancel: () => { cancelled = true; }, answer: () => { /* Durable answers are included in every synchronization until acknowledged. */ },
      detach: () => { detached = true; exited.resolve({code: null, signal: null, detached: true}); }, exited: exited.promise,
    };
  }
}
