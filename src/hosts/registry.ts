import { z } from 'zod';
import type { Store } from '../store/store.js';
import type { Adapter, Backend, ExecutionHost, ModelCatalog, NativeCommand, NativeInspection, SessionPage } from '../core/types.js';
import { id, errorMessage } from '../core/util.js';
import { SshClient, RemoteError } from './ssh.js';
import type { PermissionMode } from '../core/permissions.js';

export function machineId(store: Store): string {
  const existing = store.get('receipts', 'machine-identity')?.result as string | undefined;
  if (existing) return existing;
  const value = id(); store.put('receipts', {id: 'machine-identity', result: value}); return value;
}
const optionsSchema = z.object({id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/).refine(value => value !== 'local'), ssh: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/), directory: z.string().startsWith('/'), node: z.string().min(1), dataDir: z.string().startsWith('/')});
interface HostHealth {id: string; online: boolean; hostname?: string; active?: number; tools?: {name: string; available: boolean; version?: string}[]; error?: string}
export class HostRegistry {
  private closing = false;
  private clients = new Map<string, SshClient>();
  readonly owner: string;
  constructor(private store: Store) { this.owner = machineId(store); }
  get(hostId: string): ExecutionHost {
    const host = this.store.get('hosts', hostId);
    if (!host) throw new Error(`执行主机 ${hostId} 未配置。请先使用 codeorbit host add。`);
    return host;
  }
  async add(raw: unknown): Promise<ExecutionHost> {
    const options = optionsSchema.parse(raw);
    const existing = this.store.get('hosts', options.id);
    if (existing) throw new Error('该主机名已配置，请使用 host check 检查。');
    const client = new SshClient(options);
    try {
      const hello = await client.call<{workerId: string; storage: Record<Backend, string>}>('node.hello');
      if (this.store.all('hosts').some(h => h.workerId === hello.workerId)) throw new Error('该 worker 已通过另一个主机名接入，不能重复注册。');
      await client.call('node.claim', {owner: this.owner, workerId: hello.workerId});
      const host = this.store.put('hosts', {...options, ...hello, lastSeen: Date.now()});
      this.clients.set(host.id, client); return host;
    } catch (error) { client.close(); throw error; }
  }
  async call<T>(hostId: string, action: string, params: Record<string, unknown> = {}): Promise<T> {
    const host = this.get(hostId);
    let client = this.clients.get(hostId);
    if (!client) { client = new SshClient(host); this.clients.set(hostId, client); }
    try {
      const result = await client.call<T>(action, {...params, owner: this.owner, workerId: host.workerId});
      if (!this.closing) this.store.put('hosts', {...this.get(hostId), lastSeen: Date.now(), error: undefined}); return result;
    } catch (error) { if (!this.closing) this.store.put('hosts', {...this.get(hostId), error: errorMessage(error)}); throw error; }
  }
  async requireFileTransfer(hostId: string): Promise<void> {
    const hello = await this.call<{workerId: string; fileTransfer?: number}>(hostId, 'node.hello');
    if (hello.workerId !== this.get(hostId).workerId) throw new RemoteError('执行节点身份已变化。', true);
    if (hello.fileTransfer !== 1) throw new RemoteError('该 worker 不支持文件回传，请升级并重启 worker。', true);
  }
  async requirePermissionMode(hostId: string, mode: PermissionMode): Promise<void> {
    const hello = await this.call<{workerId: string; permissionModes?: string[]}>(hostId, 'node.hello');
    if (hello.workerId !== this.get(hostId).workerId) throw new RemoteError('执行节点身份已变化。', true);
    if (!hello.permissionModes?.includes(mode)) throw new RemoteError('该 worker 版本不支持实例权限，请升级并重启 worker 后重试。', true);
  }
  async check(hostId?: string): Promise<HostHealth[]> {
    const hosts = hostId ? [this.get(hostId)] : this.store.all('hosts');
    return Promise.all(hosts.map(async host => {
      try { const info = await this.call<Omit<HostHealth, 'id' | 'online'>>(host.id, 'node.health'); return {id: host.id, online: true, ...info}; }
      catch (error) { return {id: host.id, online: false, error: errorMessage(error)}; }
    }));
  }
  adapter(hostId: string, backend: Backend): Adapter {
    const invoke = <T>(method: string, cwd: string, extra: Record<string, unknown> = {}) => this.call<T>(hostId, 'node.adapter', {backend, method, cwd, ...extra});
    return {
      create: cwd => invoke<string | undefined>('create', cwd), resume: (cwd, sessionId) => invoke<void>('resume', cwd, {sessionId}), list: (cwd, cursor) => invoke<SessionPage>('list', cwd, {cursor}),
      models: cwd => invoke<ModelCatalog>('models', cwd), commands: cwd => invoke<NativeCommand[]>('commands', cwd), inspect: (cwd, sessionId) => invoke<NativeInspection>('inspect', cwd, {sessionId}),
      run: async () => { throw new Error('远端任务必须通过持久化执行队列提交。'); }, close: async () => {},
    };
  }
  close(): void { this.closing = true; for (const client of this.clients.values()) client.close(); this.clients.clear(); }
}
