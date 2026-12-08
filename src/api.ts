import { createServer, request as httpRequest, type Server } from 'node:http';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { z } from 'zod';
import type { Service } from './core/service.js';
import { id, errorMessage } from './core/util.js';
import { nodeDispatch } from './hosts/node-api.js';
import { SessionBusyError } from './core/errors.js';
import { SubmissionRejectedError } from './hosts/protocol.js';
import { authorizeTaskTool } from './tasks/capability.js';

import { permissionModeSchema } from './core/permissions.js';
import { socketPath, prepareSocketDirectory } from './core/socket.js';
export { socketPath } from './core/socket.js';

const backend = z.enum(['codex', 'opencode', 'claude']);
const envelope = z.object({id: z.string().min(1), action: z.string(), params: z.record(z.string(), z.unknown()).default({})});
const readActions = new Set(['status', 'agents', 'sessions', 'run', 'permissions', 'model', 'usage', 'agent.commands', 'host.list', 'host.check', 'task.list', 'task.status', 'task.tool']);

export async function dispatch(service: Service, raw: unknown): Promise<unknown> {
  const request = envelope.parse(raw);
  if (request.action === 'task.tool') {
    const p = z.object({runId: z.string(), token: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()).default({})}).parse(request.params);
    const parent = authorizeTaskTool(service, p.runId, p.token);
    await service.requireChannel(parent.channelId!);
    const args = p.arguments;
    const taskId = () => z.string().min(1).parse(args.taskId);
    if (p.tool === 'task_list') return service.tasks.list(parent.channelId!);
    if (p.tool === 'task_status') return service.tasks.status(taskId(), parent.channelId!);
    if (p.tool === 'task_submit' || p.tool === 'schedule_create') {
      // Scope, identity and permissions come from the parent, never tool arguments.
      if ('permission' in args || 'channel' in args || 'backend' in args) throw new Error('子任务不能覆盖父任务权限、频道或后端。');
      if (p.tool === 'task_submit' && args.cron) throw new Error('定时任务请使用 schedule_create。');
      if (p.tool === 'schedule_create' && !args.cron) throw new Error('需要提供 cron。');
      return service.tasks.create(parent.channelId!, parent.userId, `tool:${parent.id}:${request.id}`, {...args, permission: parent.permissionMode}, parent.id);
    }
    const controls = {task_cancel: 'cancel', schedule_pause: 'pause', schedule_resume: 'resume', schedule_delete: 'delete'} as const;
    if (p.tool in controls) {
      const existing = service.tasks.get(taskId(), parent.channelId!);
      if (existing.userId !== parent.userId && existing.userId !== 'local') throw new Error('只能管理本人创建的计划。');
      if (p.tool === 'schedule_resume' && existing.permissionMode !== parent.permissionMode) throw new Error('不能恢复与父会话权限不同的计划。');
      return service.tasks.control(existing.id, parent.channelId!, controls[p.tool as keyof typeof controls]);
    }
    if (p.tool === 'schedule_update') {
      const existing = service.tasks.get(taskId(), parent.channelId!);
      if (existing.userId !== parent.userId && existing.userId !== 'local') throw new Error('只能管理本人创建的计划。');
      if (existing.permissionMode !== parent.permissionMode) throw new Error('不能修改与父会话权限不同的计划。');
      const {taskId: _, ...patch} = args;
      if ('permission' in patch) throw new Error('不能通过工具更改执行权限。');
      return service.tasks.update(existing.id, parent.channelId!, patch);
    }
    throw new Error('未知后台任务工具。');
  }
  if (request.action.startsWith('node.')) return nodeDispatch(service, request.action, request.params);
  const cached = service.store.get('receipts', request.id);
  if (cached && !readActions.has(request.action)) return cached.result;
  const p = request.params;
  const str = (key: string): string => z.string().min(1).parse(p[key]);
  const optional = (key: string): string | undefined => z.string().optional().parse(p[key]);
  if (typeof p.channel === 'string' && request.action !== 'bind') await service.requireChannel(p.channel);
  let result: unknown;
  switch (request.action) {
    case 'task.create': result = service.tasks.create(str('channel'), 'local', `cli:${request.id}`, p.task); break;
    case 'task.list': result = service.tasks.list(str('channel')); break;
    case 'task.status': result = service.tasks.status(str('task'), str('channel')); break;
    case 'task.update': result = service.tasks.update(str('task'), str('channel'), p.patch); break;
    case 'task.run': result = service.tasks.runNow(str('task'), str('channel'), request.id); break;
    case 'task.control': result = service.tasks.control(str('task'), str('channel'), z.enum(['pause', 'resume', 'delete', 'cancel']).parse(p.control)); break;
    case 'status': result = service.status(optional('channel')); break;
    case 'bind': {
      const host = str('host');
      if (service.config.discord.enabled) {
        if (!service.routing) throw new Error('Discord 尚未就绪，无法保存频道归属。');
        result = await service.routing.bind(str('channel'), str('guild'), str('path'), host);
      } else {
        if (!service.isDevice(host)) throw new Error(`当前设备为 ${service.deviceName}，请显式指定 --host ${service.deviceName}。`);
        result = await service.bind(str('channel'), optional('guild') ?? 'local', str('path'));
      }
      break;
    }
    case 'host.add': {
      if (service.config.discord.enabled) throw new Error('每台设备应直接连接 Discord，不再通过网关添加 SSH 主机。');
      if (service.config.role === 'worker') throw new Error('worker 不能接入其他主机，请在网关配置。');
      result = await service.hosts.add(p); break;
    }
    case 'host.list': result = [{id: service.deviceName, deviceId: service.hosts.owner, online: true}]; break;
    case 'host.check': result = service.config.discord.enabled ? [{id: service.deviceName, deviceId: service.hosts.owner, online: true}] : await service.hosts.check(optional('host')); break;
    case 'unbind': if (service.config.discord.enabled) await service.routing!.unbind(str('channel')); else service.unbind(str('channel')); result = {ok: true}; break;
    case 'agents': result = service.agents(str('channel')); break;
    case 'model': result = await service.modelInfo(str('channel'), optional('agent'), z.boolean().optional().parse(p.refresh)); break;
    case 'model.set': result = await service.setModel(str('channel'), optional('agent'), {model: optional('model'), effort: optional('effort')}, z.boolean().optional().parse(p.reset)); break;
    case 'usage': result = await service.usage(str('channel'), optional('agent'), optional('run')); break;
    case 'agent.commands': result = await service.nativeCommands(str('channel'), optional('agent')); break;
    case 'agent.command': result = await service.nativeCommand({channelId: str('channel'), agentName: optional('agent'), name: str('name'), arguments: optional('arguments'), sourceId: `cli:${request.id}`, userId: 'local'}); break;
    case 'agent.start': result = await service.startAgent(str('channel'), backend.parse(p.backend), optional('name'), optional('resume'), request.id, permissionModeSchema.optional().parse(p.permission)); break;
    case 'switch': {
      const agent = service.agents(str('channel')).find(a => a.name === str('agent') || a.id === str('agent'));
      if (!agent) throw new Error('找不到该实例。');
      result = service.switch(str('channel'), agent.id);
      break;
    }
    case 'sessions': result = await service.sessions(backend.parse(p.backend), str('path'), optional('cursor'), optional('host')); break;
    case 'send': result = service.send({sourceId: `cli:${request.id}`, userId: 'local', channelId: str('channel'), text: str('text'), agentName: optional('agent')}); break;
    case 'file': result = service.sendFile({channelId: str('channel'), path: str('path'), sourceId: `cli:${request.id}`, userId: 'local'}); break;
    case 'sh': result = await service.shell({sourceId: `cli:${request.id}`, userId: 'local', command: str('command'), path: optional('path'), channelId: optional('channel'), hostId: optional('host')}); break;
    case 'run': result = service.getRun(str('run')); break;
    case 'cancel': result = service.cancel({runId: optional('run'), channelId: optional('channel'), agentName: optional('agent'), all: z.boolean().optional().parse(p.all)}); break;
    case 'permissions': result = service.store.all('permissions').filter(permission => permission.state === 'pending'); break;
    case 'approve': service.answer(str('permission'), str('choice')); result = {ok: true}; break;
    case 'recover': result = await service.recover(optional('run')); break;
    case 'withdraw': service.withdraw(str('run')); result = {ok: true}; break;
    case 'retry-delivery': service.retryDelivery(str('run')); result = {ok: true}; break;
    case 'concurrency': result = service.concurrency(str('channel'), z.enum(['serial', 'parallel']).parse(p.mode)); break;
    default: throw new Error('未知本机操作。');
  }
  // Read-only requests remain fresh even when a caller reuses its request ID.
  if (!readActions.has(request.action)) service.store.put('receipts', {id: request.id, result});
  return result;
}

export async function listen(service: Service, shutdown: () => void): Promise<Server> {
  prepareSocketDirectory(service.config.dataDir);
  const path = socketPath(service.config.dataDir);
  if (existsSync(path)) unlinkSync(path);
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    try {
      if (req.method === 'GET' && req.url === '/health') { res.end(JSON.stringify({ok: true, pid: process.pid, managedService: process.env.CODEORBIT_MANAGED_SERVICE})); return; }
      if (req.method !== 'POST' || req.url !== '/command') { res.writeHead(404).end(); return; }
      let body = '';
      for await (const chunk of req) {
        body += String(chunk);
        if (body.length > 1024 * 1024) throw new Error('请求内容超过 1 MiB。');
      }
      const message = envelope.parse(JSON.parse(body));
      if (message.action === 'shutdown') { res.end(JSON.stringify({ok: true, result: {stopping: true}})); setTimeout(shutdown, 20); return; }
      const action = () => dispatch(service, message);
      const channel = message.params.channel;
      const direct = ['cancel', 'approve', 'recover', 'status', 'run', 'permissions'].includes(message.action);
      const result = typeof channel === 'string' && !direct ? await service.commands.run(channel, action) : await action();
      res.end(JSON.stringify({ok: true, result}));
    } catch (error) { res.writeHead(400).end(JSON.stringify({ok: false, error: errorMessage(error), notSubmitted: error instanceof SubmissionRejectedError, ...(error instanceof SessionBusyError ? {errorCode: 'session_busy', sessionId: error.sessionId} : {})})); }
  });
  server.once('close', () => { try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') service.emit('fault', error); } });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, () => { chmodSync(path, 0o600); resolve(); }); });
  return server;
}

export function call<T = unknown>(dataDir: string, action: string, params: Record<string, unknown> = {}, requestId = id()): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const body = JSON.stringify({id: requestId, action, params});
    const req = httpRequest({socketPath: socketPath(dataDir), path: '/command', method: 'POST', headers: {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body)}}, res => {
      let output = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { output += chunk; });
      res.on('end', () => {
        try {
          const response = JSON.parse(output) as {ok: boolean; result: T; error?: string; errorCode?: string; sessionId?: string; notSubmitted?: boolean};
          if (response.ok) resolve(response.result);
          else reject(response.errorCode === 'session_busy' ? new SessionBusyError('codex', response.sessionId ?? '') : response.notSubmitted ? new SubmissionRejectedError(response.error) : new Error(response.error));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', error => reject(new Error(`无法连接 CodeOrbit 服务，请先运行 codeorbit start。${error.message}`)));
    req.setTimeout(120000, () => req.destroy(new Error('本机服务请求超时，可通过原请求 ID 查询。')));
    req.end(body);
  });
}
