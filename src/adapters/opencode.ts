import { openCodePolicy, permittedCommand } from '../core/permissions.js';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Adapter, RunContext, SessionPage, ModelCatalog, NativeCommand, NativeInspection, TokenUsage, QuotaSnapshot } from '../core/types.js';
import { childEnvironment, type WorkerConfig } from '../config/index.js';
import { deferred, id, sleep, errorMessage } from '../core/util.js';
import { numeric, subtractUsage } from '../core/usage.js';

interface NativeSession { permissions?: ReturnType<typeof openCodePolicy>; id: string; title?: string; location: {directory: string}; time: {updated: number; busy?: number; idle?: number}; outcome?: string; tokens?: any; cost?: number; model?: {id: string; providerID: string; variant?: string} }
interface NativeMessage { id: string; type: string; time: {created: number}; content?: {type: string; text?: string}[]; error?: unknown; tokens?: any; cost?: number }
interface NativePermission { id: string; sessionID: string; action: string; resources: string[]; message?: string }
interface NativeEvent { type: string; data?: {sessionID?: string; delta?: string; id?: string; name?: string; tokens?: any; cost?: number} }
const tokens = (value: any, cost?: number): TokenUsage | undefined => value ? {inputTokens: numeric(value.input), outputTokens: numeric(value.output), reasoningTokens: numeric(value.reasoning), cachedInputTokens: numeric(value.cache?.read), cacheWriteTokens: numeric(value.cache?.write), costUsd: numeric(cost)} : undefined;
const excludedCommands = new Set(['model', 'models', 'new', 'clear', 'resume', 'fork', 'exit', 'quit', 'login', 'logout', 'connect', 'theme', 'help']);

export class OpenCodeAdapter implements Adapter {
  private server?: Promise<string>;
  private child?: ChildProcess;
  private password?: string;
  constructor(private config: WorkerConfig['opencode']) {
    this.password = config.password ?? process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD ?? (config.url ? undefined : id());
  }

  private location(cwd: string): string { return new URLSearchParams({'location[directory]': cwd}).toString(); }
  async models(cwd: string): Promise<ModelCatalog> {
    let [list, selected] = await Promise.all([this.request<{data: any[]}>(`/api/model?${this.location(cwd)}`), this.request<{data: any}>(`/api/model/default?${this.location(cwd)}`)]);
    // A fresh v2 server can answer before provider plugins have settled.
    for (let attempt = 0; !list.data.length && attempt < 5; attempt++) {
      await sleep(500);
      [list, selected] = await Promise.all([this.request<{data: any[]}>(`/api/model?${this.location(cwd)}`), this.request<{data: any}>(`/api/model/default?${this.location(cwd)}`)]);
    }
    return {models: list.data.filter(model => model.enabled !== false).map(model => ({id: `${model.providerID}/${model.id}`, name: model.name, description: model.providerID, efforts: (model.variants ?? []).map((v: any) => v.id), contextWindow: numeric(model.limit?.context)})), defaults: selected.data ? {model: `${selected.data.providerID}/${selected.data.id}`} : {}};
  }
  async commands(cwd: string): Promise<NativeCommand[]> {
    const {data} = await this.request<{data: {name: string; description?: string}[]}>(`/api/command?${this.location(cwd)}`);
    return [{name: 'compact', description: '通过原生接口压缩上下文'}, ...data.filter(command => command.name !== 'compact' && !excludedCommands.has(command.name)).map(command => ({name: command.name, description: command.description ?? '', acceptsArguments: true}))];
  }
  async inspect(cwd: string, sessionId?: string): Promise<NativeInspection> {
    const result: NativeInspection = {};
    if (sessionId) {
      const {data} = await this.request<{data: NativeSession}>(`/api/session/${encodeURIComponent(sessionId)}`);
      if (data.location.directory !== cwd) throw new Error('原生会话不属于当前目录。');
      result.settings = data.model ? {model: `${data.model.providerID}/${data.model.id}`, effort: data.model.variant} : undefined;
      result.usage = {session: tokens(data.tokens, data.cost), observedAt: Date.now()};
    }
    try {
      const {data} = await this.request<{data: any}>(`/api/experimental/usage/limits?${this.location(cwd)}`);
      const windows: QuotaSnapshot['windows'] = [];
      for (const [name, meter] of Object.entries(data?.go ?? {}) as [string, any][]) windows.push({name: `OpenCode Go · ${name}`, usedPercent: numeric(meter.percent), resetsAt: numeric(meter.resetsAt), status: meter.limited ? 'limited' : 'available'});
      for (const budget of data?.budgets ?? []) windows.push({name: `Console 预算 ${budget.id}`, usedUsd: numeric(budget.spent), limitUsd: numeric(budget.limit), resetsAt: numeric(budget.resetsAt)});
      result.quota = {windows, observedAt: Date.now(), note: data ? '仅为 OpenCode Console/Go 额度，不代表第三方模型提供商的余额。' : '当前未提供 Console/Go 额度；第三方提供商余额不可查询。'};
    } catch (error) { result.quota = {windows: [], observedAt: Date.now(), note: `额度查询不可用：${errorMessage(error)}`}; }
    return result;
  }

  private endpoint(): Promise<string> {
    if (this.config.url) return Promise.resolve(this.config.url.replace(/\/$/, ''));
    this.server ??= new Promise<string>((resolve, reject) => {
      const child = spawn(this.config.command, [...this.config.args, 'serve', '--hostname', '127.0.0.1', '--port', '0'], {env: {...childEnvironment(), OPENCODE_PASSWORD: this.password}, stdio: ['ignore', 'pipe', 'pipe']});
      this.child = child;
      let output = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('OpenCode 本机服务启动超时。')); }, 30000);
      const consume = (chunk: Buffer): void => {
        output = (output + chunk.toString()).slice(-10000);
        const match = /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
        if (match?.[1]) { clearTimeout(timer); resolve(match[1]); }
      };
      child.stdout?.on('data', consume);
      child.stderr?.on('data', consume);
      child.once('error', error => { clearTimeout(timer); this.server = undefined; reject(error); });
      child.once('exit', code => { clearTimeout(timer); this.server = undefined; reject(new Error(`OpenCode 服务退出 (${code})`)); });
    });
    return this.server;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {'Content-Type': 'application/json'};
    if (this.password) headers.Authorization = 'Basic ' + Buffer.from(`${this.config.username ?? 'opencode'}:${this.password}`).toString('base64');
    return headers;
  }

  async request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal, timeout = 30000): Promise<T> {
    const response = await fetch(await this.endpoint() + path, {
      method, headers: this.headers(), body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeout ? AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]) : signal,
    });
    if (!response.ok) throw new Error(`OpenCode ${response.status} ${(await response.text()).slice(0, 2000)}`);
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }

  async create(cwd: string): Promise<string> {
    const result = await this.request<{data: NativeSession}>('/api/session', 'POST', {id: `ses_${id().replaceAll('-', '')}`, location: {directory: cwd}});
    return result.data.id;
  }

  async resume(cwd: string, sessionId: string): Promise<void> {
    const {data} = await this.request<{data: NativeSession}>(`/api/session/${encodeURIComponent(sessionId)}`);
    if (data.location.directory !== cwd) throw new Error(`会话目录为 ${data.location.directory}。`);
    if (data.time.busy && data.time.busy > (data.time.idle ?? 0)) throw new Error('该 OpenCode 会话正在其他位置执行，请完成后继续。');
  }

  async list(cwd: string, cursor?: string): Promise<SessionPage> {
    const params = new URLSearchParams({directory: cwd, limit: '20', parentID: 'null'});
    if (cursor) params.set('cursor', cursor);
    const result = await this.request<{data: NativeSession[]; cursor: {next?: string}}>(`/api/session?${params}`);
    return {sessions: result.data.map(s => ({id: s.id, title: s.title ?? s.id, cwd: s.location.directory, updatedAt: s.time.updated, status: s.outcome})), cursor: result.cursor.next ?? undefined};
  }

  private async events(signal: AbortSignal, receive: (event: NativeEvent) => void, ready: () => void): Promise<void> {
    const response = await fetch(await this.endpoint() + '/api/event', {headers: this.headers(), signal});
    if (!response.ok || !response.body) throw new Error(`OpenCode 事件连接失败 ${response.status}`);
    ready();
    let buffer = '';
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, {stream: true}).replaceAll('\r\n', '\n');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const text = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (text) receive(JSON.parse(text) as NativeEvent);
      }
    }
  }

  async run(context: RunContext): Promise<void> {
    if (context.permissionMode === 'unattended') throw new Error('自动权限目前仅支持 Codex。');
    if (context.nativeCommand && !permittedCommand(context.permissionMode, 'opencode', context.nativeCommand.name)) throw new Error('只读模式仅支持 compact 原生命令。');
    const sessionId = context.sessionId ?? await this.create(context.cwd);
    await this.resume(context.cwd, sessionId);
    context.emit({type: 'session', id: sessionId});
    if (context.signal.aborted) { context.emit({type: 'done', status: 'cancelled'}); return; }
    const root = `/api/session/${encodeURIComponent(sessionId)}`;
    if (context.permissionMode) await this.request(root, 'PATCH', {permissions: openCodePolicy(context.permissionMode)});
    const initial = (await this.request<{data: NativeSession}>(root)).data;
    if (context.permissionMode && (!initial.permissions || initial.permissions.length !== openCodePolicy(context.permissionMode).length || !openCodePolicy(context.permissionMode).every((rule, index) => { const actual = initial.permissions![index]; return actual?.action === rule.action && actual.resource === rule.resource && actual.effect === rule.effect; }))) throw new Error('OpenCode 未应用所选权限，任务未提交。请升级原生服务。');
    const baselineUsage = tokens(initial.tokens, initial.cost);
    let selected = initial.model;
    if (context.settings?.model) {
      const separator = context.settings.model.indexOf('/');
      if (separator < 1) throw new Error('OpenCode 模型应使用 provider/model 格式。');
      selected = {providerID: context.settings.model.slice(0, separator), id: context.settings.model.slice(separator + 1), ...(context.settings.effort ? {variant: context.settings.effort} : {})};
      await this.request(`${root}/model`, 'POST', {model: selected});
    }
    if (selected) context.emit({type: 'settings', settings: {model: `${selected.providerID}/${selected.id}`, effort: selected.variant}});
    const command = context.nativeCommand;
    if (command && !(await this.commands(context.cwd)).some(c => c.name === command.name)) throw new Error('该命令不在 OpenCode 的可用命令列表中。');
    const nativeId = `msg_${context.requestId.replaceAll('-', '')}`;
    const connected = deferred<void>();
    const streamController = new AbortController();
    const stream = this.events(streamController.signal, event => {
      if (event.data?.sessionID !== sessionId) return;
      if (event.type === 'session.text.delta' && event.data.delta) context.emit({type: 'text', text: event.data.delta});
      if (event.type === 'session.tool.called') context.emit({type: 'tool', text: event.data.name ?? '工具执行中'});
      if (event.type === 'session.usage.updated') {
        const session = tokens(event.data.tokens, event.data.cost);
        context.emit({type: 'usage', usage: {session, turn: subtractUsage(session, baselineUsage), observedAt: Date.now()}});
      }
    }, () => connected.resolve()).catch(error => connected.reject(error));
    const handled = new Set<string>();
    const approvals: Promise<void>[] = [];
    let submitted = false;
    let completed = false;
    let pollError: unknown;
    const cancel = (): void => { if (submitted) void this.request(`${root}/interrupt`, 'POST').catch(error => { pollError = error; }); };
    context.signal.addEventListener('abort', cancel);
    try {
      await connected.promise;
      const before = await this.request<{data: NativeMessage[]}>(`${root}/message?limit=100`);
      const baseline = new Set(before.data.map(m => m.id));
      if (context.signal.aborted) { context.emit({type: 'done', status: 'cancelled'}); return; }
      if (command?.name === 'compact') await this.request(`${root}/compact`, 'POST', {id: nativeId});
      else if (command) await this.request(`${root}/command`, 'POST', {name: command.name, text: command.arguments});
      else await this.request(`${root}/prompt`, 'POST', {id: nativeId, text: context.instructions ? `${context.input}\n\n<codeorbit-file-delivery>\n${context.instructions}\n</codeorbit-file-delivery>` : context.input, metadata: {codeorbitRunId: context.requestId}});
      submitted = true;
      context.emit({type: 'started', id: nativeId});
      if (context.signal.aborted) cancel();
      const waiter = this.request(`/api/experimental/session/${encodeURIComponent(sessionId)}/wait`, 'POST', undefined, undefined, 0).finally(() => { completed = true; });
      void waiter.catch(() => {});
      while (!completed) {
        const {data: requests} = await this.request<{data: NativePermission[]}>(`${root}/permission`);
        for (const permission of requests) {
          if (handled.has(permission.id)) continue;
          handled.add(permission.id);
          approvals.push((async () => {
            const decision = context.permissionMode === 'read-only' ? 'reject' : context.permissionMode === 'yolo' ? 'once' : await context.permission(permission.id, [permission.action, ...permission.resources, permission.message].filter(Boolean).join('\n'), [{id: 'once', label: '允许本次'}, ...(context.permissionMode ? [] : [{id: 'always', label: '持续允许'}]), {id: 'reject', label: '拒绝'}]);
            await this.request(`${root}/permission/${encodeURIComponent(permission.id)}/reply`, 'POST', {decision: ['once', 'always'].includes(decision) ? decision : 'reject'});
          })().catch(error => { if (!context.signal.aborted) pollError = error; }));
        }
        if (pollError) throw pollError;
        await sleep(500);
      }
      await waiter;
      const {data: messages} = await this.request<{data: NativeMessage[]}>(`${root}/message?limit=100`);
      const fresh = messages.filter(m => !baseline.has(m.id)).sort((a, b) => a.time.created - b.time.created);
      const text = fresh.flatMap(m => m.type === 'assistant' ? (m.content ?? []).filter(p => p.type === 'text').map(p => p.text ?? '') : []).join('\n');
      if (text) context.emit({type: 'text', text, replace: true});
      const {data: session} = await this.request<{data: NativeSession}>(root);
      const total = tokens(session.tokens, session.cost);
      const last = fresh.filter(m => m.type === 'assistant' && m.tokens).at(-1);
      const model = selected ? (await this.models(context.cwd).catch(() => undefined))?.models.find(m => m.id === `${selected.providerID}/${selected.id}`) : undefined;
      context.emit({type: 'usage', usage: {session: total, turn: subtractUsage(total, baselineUsage), contextTokens: last?.tokens ? numeric(last.tokens.input + (last.tokens.cache?.read ?? 0) + (last.tokens.cache?.write ?? 0)) : undefined, contextWindow: model?.contextWindow, model: selected ? `${selected.providerID}/${selected.id}` : undefined, observedAt: Date.now()}});
      const error = fresh.find(m => m.error)?.error;
      if (command && !text && !error && session.outcome !== 'failed' && session.outcome !== 'interrupted') context.emit({type: 'text', text: `原生命令 /${command.name} 已完成。`});
      context.emit({type: 'done', status: session.outcome === 'interrupted' ? 'cancelled' : session.outcome === 'failed' || error ? 'failed' : 'succeeded', error: error ? JSON.stringify(error) : undefined});
    } finally {
      context.signal.removeEventListener('abort', cancel);
      streamController.abort();
      await stream;
      // Outstanding permission promises are resolved by the worker when this run ends.
      void Promise.allSettled(approvals);
    }
  }

  async reconcile(cwd: string, sessionId: string, requestId: string): Promise<boolean> {
    const root = `/api/session/${encodeURIComponent(sessionId)}`;
    const {data: session} = await this.request<{data: NativeSession}>(root);
    if (session.location.directory !== cwd) return false;
    const busy = (s: NativeSession): boolean => Boolean(s.time.busy && s.time.busy > (s.time.idle ?? 0));
    if (!busy(session)) return true;
    const {data: messages} = await this.request<{data: NativeMessage[]}>(`${root}/message?limit=100`);
    const latestUser = messages.filter(m => m.type === 'user').sort((a, b) => b.time.created - a.time.created)[0];
    if (latestUser?.id !== `msg_${requestId.replaceAll('-', '')}`) return false;
    await this.request(`${root}/interrupt`, 'POST');
    for (let attempt = 0; attempt < 10; attempt++) {
      if (!busy((await this.request<{data: NativeSession}>(root)).data)) return true;
      await sleep(200);
    }
    return false;
  }

  async close(): Promise<void> {
    if (this.child?.pid && this.child.exitCode === null && !this.child.signalCode) {
      const child = this.child;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.kill('SIGTERM');
      });
    }
    this.server = undefined;
  }
}
