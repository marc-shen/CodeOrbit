import type { Store } from './store.js';
import type { Tables } from '../core/types.js';
import type { Config } from '../config/index.js';
import { storageIdentity } from '../config/index.js';
import { machineId } from '../hosts/registry.js';

const exportedTables = ['projects', 'bindings', 'agents', 'runs', 'messages', 'permissions', 'outbox', 'operations', 'selections', 'interactions'] as const;
type Records = {[K in typeof exportedTables[number]]: Tables[K][]};
export interface GatewayExport {version: 1; workerId: string; records: Records}
export function ensureIdle(store: Store): void {
  if (store.all('runs').some(r => r.holdsSlot || r.state === 'queued') || store.all('agents').some(a => ['preparing', 'resuming'].includes(a.state)) || store.all('outbox').some(o => o.state !== 'sent' || o.revision !== o.sentRevision)) throw new Error('迁移要求设备空闲且消息投递完成。');
}
export function exportHost(store: Store, hostId: string): GatewayExport {
  ensureIdle(store);
  const host = store.get('hosts', hostId); if (!host) throw new Error('未找到旧 SSH 主机。');
  const projects = store.all('projects').filter(p => p.hostId === hostId), projectIds = new Set(projects.map(p => p.id));
  const bindings = store.all('bindings').filter(b => projectIds.has(b.projectId)), bindingIds = new Set(bindings.map(b => b.id));
  const agents = store.all('agents').filter(a => projectIds.has(a.projectId)), agentIds = new Set(agents.map(a => a.id));
  const runs = store.all('runs').filter(r => projectIds.has(r.projectId)), runIds = new Set(runs.map(r => r.id));
  const channels = new Set(bindings.filter(b => b.active).map(b => b.channelId));
  return {version: 1, workerId: host.workerId, records: {
    projects, bindings, agents, runs,
    messages: store.all('messages').filter(m => runIds.has(m.runId)), permissions: store.all('permissions').filter(p => runIds.has(p.runId)), outbox: store.all('outbox').filter(o => runIds.has(o.runId)),
    operations: store.all('operations').filter(o => agentIds.has(o.agentId)), selections: store.all('selections').filter(s => bindingIds.has(s.bindingId)),
    interactions: store.all('interactions').filter(i => channels.has(i.channelId) || i.runId && runIds.has(i.runId)),
  }};
}
export function importHost(store: Store, config: Config, data: GatewayExport): void {
  ensureIdle(store);
  if (data.version !== 1 || data.workerId !== machineId(store)) throw new Error('迁移目标必须是原 worker，不能导入另一台电脑。');
  store.transaction(() => {
    const projectIds = new Map<string, string>();
    for (const p of data.records.projects) {
      const existing = store.all('projects').find(local => local.path === p.path && (local.hostId ?? 'local') === 'local');
      const project = {...p, id: existing?.id ?? p.id, hostId: 'local'};
      store.put('projects', project); projectIds.set(p.id, project.id);
    }
    for (const b of data.records.bindings) {
      if (b.active) for (const old of store.all('bindings').filter(old => old.channelId === b.channelId && old.active)) store.put('bindings', {...old, active: false});
      store.put('bindings', {...b, projectId: projectIds.get(b.projectId)!});
    }
    for (const a of data.records.agents) store.put('agents', {...a, projectId: projectIds.get(a.projectId)!, storageIdentity: storageIdentity(a.backend, config)});
    for (const r of data.records.runs) {
      const local = store.get('runs', r.id);
      store.put('runs', {...r, projectId: projectIds.get(r.projectId)!, hostId: 'local', remoteSettled: undefined, runtimeId: local?.runtimeId});
    }
    for (const key of ['messages', 'permissions', 'outbox', 'operations', 'selections', 'interactions'] as const) for (const record of data.records[key]) store.put(key, record);
    // Preserve channel task numbers and automatically generated agent names.
    for (const channel of new Set(data.records.bindings.map(b => b.channelId))) {
      store.atLeast(`run:${channel}`, Math.max(0, ...data.records.runs.filter(r => r.channelId === channel).map(r => r.number)));
      for (const backend of ['codex', 'opencode', 'claude'] as const) store.atLeast(`agent:${channel}:${backend}`, Math.max(0, ...data.records.agents.filter(a => a.channelId === channel && a.backend === backend).map(a => Number(a.name.slice(backend.length + 1))).filter(Number.isSafeInteger)));
    }
    store.delete('receipts', 'node-owner');
  });
}
