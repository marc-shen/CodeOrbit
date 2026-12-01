import { join } from 'node:path';
import { filesSchema, readFileChunk } from '../core/files.js';
import { hostname } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Service } from '../core/service.js';
import type { Agent, Run, RemoteSnapshot } from '../core/types.js';
import { finishedStates } from '../core/types.js';
import { storageIdentity } from '../config/index.js';
import { machineId } from './registry.js';
import { SubmissionRejectedError } from './protocol.js';
import { projectPath, errorMessage } from '../core/util.js';

import { permissionModes, permissionModeSchema } from '../core/permissions.js';

const backend = z.enum(['codex', 'opencode', 'claude']);
const incoming = z.object({id: z.string().uuid(), cwd: z.string().min(1), kind: z.enum(['shell', 'agent', 'file']), deliverFiles: z.boolean().optional(), input: z.string().min(1), generation: z.string().uuid(), nativeSessionId: z.string().optional(), permissionMode: permissionModeSchema.optional(), settings: z.object({model: z.string().optional(), effort: z.string().optional()}).optional(), nativeCommand: z.object({name: z.string().min(1), arguments: z.string()}).optional()});

export async function nodeDispatch(service: Service, action: string, p: Record<string, unknown>): Promise<unknown> {
  if (service.config.role !== 'worker') throw new Error('该服务不是执行节点，请使用 start --worker 启动独立 worker。');
  const workerId = machineId(service.store);
  if (action === 'node.hello') return {workerId, fileTransfer: 1, permissionModes: [...permissionModes], storage: Object.fromEntries(['codex', 'opencode', 'claude'].map(b => [b, storageIdentity(backend.parse(b), service.config)]))};
  if (p.workerId !== workerId) throw new Error('执行节点身份已变化，拒绝向未知节点投递任务。');
  const owner = z.string().uuid().parse(p.owner);
  const claimed = service.store.get('receipts', 'node-owner')?.result;
  if (action === 'node.claim') {
    if (claimed && claimed !== owner) throw new Error('该 worker 已属于另一个网关，不能同时接入两个网关。');
    service.store.put('receipts', {id: 'node-owner', result: owner}); return {claimed: true};
  }
  if (claimed !== owner) throw new Error('网关身份不匹配。');
  if (action === 'node.health') {
    const execute = promisify(execFile);
    const tools = await Promise.all(['codex', 'opencode', 'claude'].map(async name => {
      try { const {stdout} = await execute(service.config[backend.parse(name)].command, ['--version'], {timeout: 5000}); return {name, available: true, version: stdout.trim()}; }
      catch { return {name, available: false}; }
    }));
    return {workerId, hostname: hostname(), role: 'worker', tools, active: service.store.all('runs').filter(r => r.holdsSlot).length};
  }
  if (action === 'node.path') return projectPath(z.string().min(1).parse(p.path));
  if (action === 'node.adapter') {
    const kind = backend.parse(p.backend), adapter = service.adapter(kind);
    const cwd = await projectPath(z.string().parse(p.cwd));
    const sessionId = z.string().optional().parse(p.sessionId);
    switch (p.method) {
      case 'create': return adapter.create(cwd);
      case 'resume': {
        if (!sessionId) throw new Error('缺少原生会话 ID。');
        if (service.store.all('runs').some(r => r.nativeSessionId === sessionId && (r.holdsSlot || r.state === 'queued'))) throw new Error('该原生会话仍有 worker 任务，请先等待或取消。');
        await adapter.resume(cwd, sessionId);
        for (const agent of service.store.all('agents').filter(a => a.backend === kind && a.nativeSessionId === sessionId)) service.store.put('agents', {...agent, state: 'ready', error: undefined, errorCode: undefined});
        return {resumed: true};
      }
      case 'list': return adapter.list(cwd, z.string().optional().parse(p.cursor));
      case 'models': return adapter.models?.(cwd);
      case 'commands': return adapter.commands?.(cwd) ?? [];
      case 'inspect': return adapter.inspect?.(cwd, sessionId) ?? {};
      default: throw new Error('不支持该原生管理操作。');
    }
  }
  const runId = z.string().uuid().parse(p.runId);
  if (action === 'node.file') {
    const run = service.getRun(runId);
    if (run.sourceId !== `node:${owner}:${runId}`) throw new Error('任务不属于当前网关。');
    const file = filesSchema.parse(run.files ?? []).find(file => file.id === z.string().uuid().parse(p.fileId));
    if (!file) throw new Error('找不到任务附件。');
    return readFileChunk(join(service.config.dataDir, 'runs', run.id), file, z.number().int().nonnegative().parse(p.offset));
  }
  if (action === 'node.recover') {
    const run = service.getRun(runId);
    if (run.sourceId !== `node:${owner}:${runId}`) throw new Error('任务不属于当前网关。');
    return service.recover(runId);
  }
  if (action !== 'node.sync') throw new Error('未知 worker 操作。');
  return service.commands.run(`node:${runId}`, async (): Promise<RemoteSnapshot> => {
    let run = service.store.get('runs', runId);
    if (!run) {
      const fields = incoming.parse(p.run);
      if (fields.id !== runId) throw new Error('任务标识不一致。');
      const project = await service.ensureProject(fields.cwd);
      const concurrency = z.enum(['serial', 'parallel']).parse(p.concurrency);
      const limit = z.number().int().min(1).max(64).parse(p.limit);
      service.store.put('projects', {...project, concurrency, limit});
      let agent: Agent | undefined;
      if (fields.kind === 'agent') {
        const remoteAgent = z.object({id: z.string().uuid(), name: z.string(), backend, permissionMode: permissionModeSchema.optional()}).parse(p.agent);
        if (remoteAgent.permissionMode !== fields.permissionMode) throw new Error('任务权限与实例不一致。');
        agent = service.store.get('agents', remoteAgent.id);
        if (agent && agent.permissionMode !== fields.permissionMode) throw new Error('实例权限不能通过新任务修改。');
        if (agent && (agent.projectId !== project.id || agent.channelId !== `node:${owner}` || agent.backend !== remoteAgent.backend)) throw new Error('实例归属不一致。');
        if (agent && agent.state !== 'ready') throw new Error('worker 会话需要从原生历史恢复后才能继续。');
        agent ??= service.store.put('agents', {...remoteAgent, channelId: `node:${owner}`, projectId: project.id, storageIdentity: storageIdentity(remoteAgent.backend, service.config), nativeSessionId: fields.nativeSessionId, state: 'ready', createdAt: Date.now()});
        if (agent.nativeSessionId !== fields.nativeSessionId) throw new Error('原生会话进度不一致，请先同步旧任务。');
      }
      run = {...fields, sourceId: `node:${owner}:${runId}`, userId: owner, projectId: project.id, cwd: project.path, agentId: agent?.id, number: service.store.next('run:node'), state: p.cancel === true ? 'cancelled' : 'queued', holdsSlot: false, output: '', createdAt: Date.now(), finishedAt: p.cancel === true ? Date.now() : undefined};
      service.saveRun(run);
    }
    if (run.sourceId !== `node:${owner}:${runId}`) throw new Error('任务不属于当前网关。');
    if (p.cancel === true && !finishedStates.has(run.state)) service.cancel({runId});
    const answers = z.array(z.object({nativeId: z.string(), choice: z.string()})).default([]).parse(p.answers);
    for (const answer of answers) {
      const permission = service.store.all('permissions').find(v => v.runId === runId && v.nativeId === answer.nativeId && v.state === 'pending');
      if (permission) {
        try { service.answer(permission.id, answer.choice); }
        catch (error) { if (!finishedStates.has(service.getRun(runId).state)) throw new Error(errorMessage(error)); }
      }
    }
    const current = service.getRun(runId);
    const agent = current.agentId ? service.store.get('agents', current.agentId) : undefined;
    return {run: current, permissions: service.store.all('permissions').filter(v => v.runId === runId), agent: agent ? {state: agent.state, error: agent.error, errorCode: agent.errorCode} : undefined};
  }).catch(error => {
    if (!service.store.get('runs', runId)) throw new SubmissionRejectedError(errorMessage(error));
    throw error;
  });
}
