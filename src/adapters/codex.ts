import { codexPolicy, type PermissionMode } from '../core/permissions.js';
import type { Adapter, RunContext, SessionPage, ModelCatalog, ModelSettings, NativeCommand, NativeInspection, TokenUsage, UsageSnapshot, QuotaSnapshot } from '../core/types.js';
import { open } from 'node:fs/promises';
import { numeric, subtractUsage } from '../core/usage.js';
import type { WorkerConfig } from '../config/index.js';
import { deferred, errorMessage, sleep } from '../core/util.js';
import { RpcClient, type RpcMessage } from './rpc.js';
import { hasActiveWriter, SessionBusyError } from '../core/errors.js';

interface Thread { id: string; cwd: string; name?: string; preview?: string; updatedAt: number; path?: string; model?: string; reasoningEffort?: string; status?: {type: string} }
interface Turn { id: string; status: string; error?: {message: string} }

function tokens(value: any): TokenUsage | undefined {
  if (!value) return undefined;
  return {inputTokens: numeric(value.inputTokens ?? value.input_tokens), outputTokens: numeric(value.outputTokens ?? value.output_tokens), cachedInputTokens: numeric(value.cachedInputTokens ?? value.cached_input_tokens), cacheWriteTokens: numeric(value.cacheWriteInputTokens ?? value.cache_write_input_tokens), reasoningTokens: numeric(value.reasoningOutputTokens ?? value.reasoning_output_tokens), totalTokens: numeric(value.totalTokens ?? value.total_tokens)};
}
function usage(value: any): UsageSnapshot {
  const last = tokens(value.last ?? value.last_token_usage);
  return {session: tokens(value.total ?? value.total_token_usage), contextTokens: last?.totalTokens, contextWindow: numeric(value.modelContextWindow ?? value.model_context_window), observedAt: Date.now()};
}

async function savedUsage(thread: Thread): Promise<UsageSnapshot | undefined> {
  if (!thread.path) return undefined;
  const file = await open(thread.path, 'r').catch(() => undefined);
  if (!file) return undefined;
  try {
    const size = (await file.stat()).size;
    const buffer = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
    await file.read(buffer, 0, buffer.length, size - buffer.length);
    for (const line of buffer.toString('utf8').split('\n').reverse()) {
      try { const event = JSON.parse(line); if (event.type === 'event_msg' && event.payload?.type === 'token_count' && event.payload.info) return {...usage(event.payload.info), observedAt: Date.parse(event.timestamp) || Date.now()}; } catch { /* A partial boundary line is not a record. */ }
    }
  } finally { await file.close(); }
  return undefined;
}

export class CodexAdapter implements Adapter {
  private connection?: Promise<RpcClient>;
  constructor(private config: WorkerConfig['codex']) {}

  private client(): Promise<RpcClient> {
    this.connection ??= (async () => {
      const rpc = new RpcClient(this.config.command, [...this.config.args, 'app-server']);
      rpc.once('failure', () => { this.connection = undefined; });
      try {
        await rpc.request('initialize', { clientInfo: {name: 'codeorbit', version: '0.1.0'}, capabilities: {} });
        rpc.send({ method: 'initialized', params: {} });
        return rpc;
      } catch (error) { await rpc.close(); this.connection = undefined; throw error; }
    })();
    return this.connection;
  }

  async create(_cwd: string): Promise<undefined> {
    // Empty Codex threads are not persisted. Allocate on the first real turn,
    // in the worker that will submit it, rather than leaving an unusable ID.
    await this.client();
    return undefined;
  }

  private settings(settings?: ModelSettings, mode?: PermissionMode, bridge?: RunContext['taskBridge']): Record<string, unknown> {
    const config = {...this.config.config};
    // Explicit per-instance policy wins over the bridge's legacy defaults.
    if (mode) for (const key of Object.keys(config)) if (/^(default_permissions|permissions|approval_policy|sandbox_mode|sandbox_workspace_write)(\.|$)/.test(key)) delete config[key];
    if (mode === 'unattended') config['sandbox_workspace_write.network_access'] = true;
    config['mcp_servers.codeorbit_tasks'] = bridge ? {command: process.execPath, args: [bridge.script], default_tools_approval_mode: 'approve',
      env: {CODEORBIT_TASK_DATA: bridge.dataDir, CODEORBIT_TASK_RUN: bridge.runId, CODEORBIT_TASK_TOKEN: bridge.token}, enabled: true} : {command: process.execPath, args: [], enabled: false};
    return {...config, ...(settings?.model ? {model: settings.model} : {}), ...(settings?.effort ? {model_reasoning_effort: settings.effort} : {})};
  }

  async resume(cwd: string, id: string): Promise<void> {
    // A successful thread/resume owns Codex's writer lock until this app-server
    // exits. Validate with a short-lived connection so the run worker can own it.
    for (let attempt = 0; attempt < 4; attempt++) {
      const probe = new CodexAdapter(this.config);
      try { await probe.loadThread(await probe.client(), cwd, id); return; }
      catch (error) { if (!(error instanceof SessionBusyError) || attempt === 3) throw error; }
      finally { await probe.close(); }
      // Allow the previous client a short shutdown grace period without making
      // the user click repeatedly. A persistent owner is never forcibly stopped.
      await sleep(500);
    }
  }

  private async loadThread(rpc: RpcClient, cwd: string, id: string, settings?: ModelSettings, mode?: PermissionMode, bridge?: RunContext['taskBridge']): Promise<{thread: Thread; model?: string; reasoningEffort?: string; approvalPolicy?: string; sandbox?: {type: string; networkAccess?: boolean}}> {
    const {thread} = await rpc.request<{thread: Thread}>('thread/read', {threadId: id, includeTurns: false});
    if (thread.cwd !== cwd) throw new Error(`会话目录为 ${thread.cwd}，请绑定该目录。`);
    try { return await rpc.request('thread/resume', {threadId: id, cwd, config: this.settings(settings, mode, bridge), ...(mode ? {approvalPolicy: codexPolicy(mode).approvalPolicy, sandbox: codexPolicy(mode).sandbox} : {}), excludeTurns: true}); }
    catch (error) { if (hasActiveWriter(error)) throw new SessionBusyError('codex', id); throw error; }
  }

  async models(cwd: string): Promise<ModelCatalog> {
    const rpc = await this.client();
    const models: ModelCatalog['models'] = [];
    let cursor: string | null = null;
    let defaults: ModelSettings = {};
    do {
      const page: any = await rpc.request('model/list', {limit: 100, cursor});
      for (const model of page.data) {
        models.push({id: model.model, name: model.displayName, description: model.description, efforts: model.supportedReasoningEfforts.map((e: any) => e.reasoningEffort), defaultEffort: model.defaultReasoningEffort});
        if (model.isDefault) defaults = {model: model.model, effort: model.defaultReasoningEffort};
      }
      cursor = page.nextCursor ?? null;
    } while (cursor);
    const effective: any = await rpc.request('config/read', {cwd, includeLayers: false});
    return {models, defaults: {model: String(this.config.config.model ?? effective.config?.model ?? defaults.model ?? ''), effort: String(this.config.config.model_reasoning_effort ?? effective.config?.model_reasoning_effort ?? defaults.effort ?? '')}};
  }

  async commands(): Promise<NativeCommand[]> {
    return [{name: 'compact', description: '压缩当前原生会话的上下文'}, {name: 'review', description: '审查未提交的修改；可附自定义审查要求', acceptsArguments: true}, {name: 'rename', description: '修改原生会话标题', acceptsArguments: true}];
  }

  async inspect(cwd: string, sessionId?: string): Promise<NativeInspection> {
    const rpc = await this.client(); const result: NativeInspection = {};
    if (sessionId) {
      const {thread} = await rpc.request<{thread: Thread}>('thread/read', {threadId: sessionId, includeTurns: false});
      if (thread.cwd !== cwd) throw new Error('原生会话不属于当前目录。');
      result.settings = {model: thread.model, effort: thread.reasoningEffort}; result.usage = await savedUsage(thread);
    }
    try {
      const response: any = await rpc.request('account/rateLimits/read', {});
      const windows: QuotaSnapshot['windows'] = [];
      const limits = response.rateLimitsByLimitId ? Object.values(response.rateLimitsByLimitId) : [response.rateLimits];
      for (const limit of limits as any[]) for (const key of ['primary', 'secondary']) {
        const window = limit?.[key]; if (!window) continue;
        windows.push({name: `${limit.limitName ?? limit.limitId ?? '账号'} · ${window.windowDurationMins ? window.windowDurationMins + ' 分钟' : key}`, usedPercent: numeric(window.usedPercent), resetsAt: numeric(window.resetsAt) === undefined ? undefined : window.resetsAt * 1000});
      }
      result.quota = {windows, observedAt: Date.now(), note: windows.length ? undefined : '该登录方式未提供账号配额。'};
    } catch (error) { result.quota = {windows: [], observedAt: Date.now(), note: `额度查询不可用：${errorMessage(error)}`}; }
    return result;
  }

  async list(cwd: string, cursor?: string): Promise<SessionPage> {
    const result = await (await this.client()).request<{data: Thread[]; nextCursor?: string}>('thread/list', {
      cwd, cursor, limit: 20, sortKey: 'updated_at', sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
    });
    return {sessions: result.data.map(t => ({id: t.id, title: t.name || t.preview || t.id, cwd: t.cwd, updatedAt: t.updatedAt * 1000, status: t.status?.type})), cursor: result.nextCursor ?? undefined};
  }

  async run(context: RunContext): Promise<void> {
    const rpc = await this.client();
    if (context.signal.aborted) { context.emit({type: 'done', status: 'cancelled'}); return; }
    const loaded = context.sessionId ? await this.loadThread(rpc, context.cwd, context.sessionId, context.settings, context.permissionMode, context.taskBridge) : await rpc.request<{thread: Thread; model?: string; reasoningEffort?: string; approvalPolicy?: string; sandbox?: {type: string; networkAccess?: boolean}}>('thread/start', {cwd: context.cwd, config: this.settings(context.settings, context.permissionMode, context.taskBridge), ...(context.permissionMode ? {approvalPolicy: codexPolicy(context.permissionMode).approvalPolicy, sandbox: codexPolicy(context.permissionMode).sandbox} : {})});
    if (context.permissionMode) {
      const policy = codexPolicy(context.permissionMode);
      if (loaded.approvalPolicy !== policy.approvalPolicy || loaded.sandbox?.type !== policy.sandboxPolicy.type || (context.permissionMode === 'read-only' && loaded.sandbox.networkAccess !== false)) throw new Error('Codex 未应用所选权限；任务未提交，请检查原生版本或管理员策略。');
    }
    const sessionId = loaded.thread.id;
    context.emit({type: 'session', id: sessionId});
    context.emit({type: 'settings', settings: {model: loaded.model ?? context.settings?.model, effort: loaded.reasoningEffort ?? context.settings?.effort}});
    const baseline = context.sessionId ? (await savedUsage(loaded.thread))?.session : {inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0};
    if (context.signal.aborted) { context.emit({type: 'done', status: 'cancelled'}); return; }
    const completion = deferred<Turn>();
    // A fast turn can finish before turn/start's response arrives.
    let turnId: string | undefined;
    const streamed = new Set<string>();
    const reportDeltas = new Map<string, string>();
    const reportMessages = new Map<string, {text: string; phase?: string | null}>();
    const interrupt = (): void => {
      if (turnId) void rpc.request('turn/interrupt', {threadId: sessionId, turnId}).catch(error => completion.reject(error));
    };
    const failure = (error: Error): void => completion.reject(error);
    const receive = (message: RpcMessage): void => {
      const p = message.params ?? {};
      if (p.threadId !== sessionId) return;
      if (message.method === 'thread/tokenUsage/updated') {
        const next = usage(p.tokenUsage); context.emit({type: 'usage', usage: {...next, turn: subtractUsage(next.session, baseline), model: loaded.model ?? context.settings?.model}});
      }
      if (message.id !== undefined) { void this.answer(rpc, message, context).catch(completion.reject); return; }
      if (message.method === 'turn/started') {
        turnId = (p.turn as Turn).id;
        context.emit({type: 'started', id: turnId});
        if (context.signal.aborted) interrupt();
      }
      if (turnId && p.turnId && p.turnId !== turnId) return;
      if (message.method === 'item/agentMessage/delta') {
        streamed.add(String(p.itemId));
        if (context.finalOnly) reportDeltas.set(String(p.itemId), (reportDeltas.get(String(p.itemId)) ?? '') + String(p.delta ?? ''));
        else context.emit({type: 'text', text: String(p.delta ?? '')});
      }
      if (message.method === 'item/completed') {
        const item = p.item as {id: string; type: string; text?: string; command?: string; phase?: string | null};
        if (item.type === 'agentMessage') {
          if (context.finalOnly) reportMessages.set(item.id, {text: item.text ?? reportDeltas.get(item.id) ?? '', phase: item.phase});
          else if (!streamed.has(item.id) && item.text) context.emit({type: 'text', text: item.text + '\n'});
        }
        if (item.type === 'commandExecution') context.emit({type: 'tool', text: item.command ?? '命令执行完成'});
      }
      if (message.method === 'turn/completed' && (!turnId || (p.turn as Turn).id === turnId)) completion.resolve(p.turn as Turn);
    };
    rpc.on('message', receive);
    rpc.on('failure', failure);
    context.signal.addEventListener('abort', interrupt);
    // Attach a rejection handler while the start request is still pending.
    void completion.promise.catch(() => {});
    try {
      const command = context.nativeCommand;
      if (command?.name === 'rename') {
        if (!command.arguments.trim()) throw new Error('rename 需要提供新标题。');
        await rpc.request('thread/name/set', {threadId: sessionId, name: command.arguments.trim()});
        context.emit({type: 'text', text: '已更新原生会话标题。'}); context.emit({type: 'done', status: 'succeeded'}); return;
      }
      if (command && !['compact', 'review'].includes(command.name)) throw new Error('该 Codex 原生命令尚未接入。');
      if (command?.name === 'compact') await rpc.request('thread/compact/start', {threadId: sessionId});
      else {
        const response = command?.name === 'review'
          ? await rpc.request<{turn: Turn}>('review/start', {threadId: sessionId, delivery: 'inline', target: command.arguments ? {type: 'custom', instructions: command.arguments} : {type: 'uncommittedChanges'}})
          : await rpc.request<{turn: Turn}>('turn/start', {threadId: sessionId, cwd: context.cwd, clientUserMessageId: context.requestId, model: context.settings?.model, effort: context.settings?.effort, ...(context.permissionMode ? {approvalPolicy: codexPolicy(context.permissionMode).approvalPolicy, sandboxPolicy: codexPolicy(context.permissionMode).sandboxPolicy} : {}), input: [{type: 'text', text: context.input}, ...(context.instructions ? [{type: 'text', text: context.instructions}] : [])]});
        turnId = response.turn.id;
      }
      if (turnId) context.emit({type: 'started', id: turnId});
      if (context.signal.aborted) interrupt();
      const result = await completion.promise;
      if (context.finalOnly && !command) {
        const messages = [...reportMessages.values()];
        const final = messages.filter(m => m.phase === 'final_answer');
        // Older servers/models may omit phase; use the last complete message,
        // never concatenate preparatory commentary into the delivered report.
        const text = final.length ? final.map(m => m.text).join('\n\n')
          : messages.filter(m => !m.phase).at(-1)?.text ?? (!messages.length ? [...reportDeltas.values()].at(-1) : undefined);
        if (result.status === 'completed' && !text?.trim()) throw new Error('报告任务没有返回最终正文。');
        if (text) context.emit({type: 'text', text, replace: true});
      }
      if (command?.name === 'compact' && result.status === 'completed') context.emit({type: 'text', text: '原生上下文压缩已完成。'});
      context.emit({type: 'done', status: result.status === 'completed' ? 'succeeded' : result.status === 'interrupted' ? 'cancelled' : 'failed', error: result.error?.message});
    } finally {
      rpc.off('message', receive);
      rpc.off('failure', failure);
      context.signal.removeEventListener('abort', interrupt);
    }
  }

  private async answer(rpc: RpcClient, message: RpcMessage, context: RunContext): Promise<void> {
    const p = message.params ?? {};
    const name = message.method ?? '';
    try {
      if (name.endsWith('/requestApproval')) {
        const answer = context.permissionMode === 'read-only' || context.permissionMode === 'unattended' ? 'deny' : context.permissionMode === 'yolo' ? 'allow' : await context.permission(String(message.id), String(p.command ?? p.reason ?? JSON.stringify(p.permissions ?? p)), [{id: 'allow', label: '允许本次'}, {id: 'deny', label: '拒绝'}]);
        const result = name === 'item/permissions/requestApproval'
          ? {permissions: answer === 'allow' ? p.permissions : {}, scope: 'turn'}
          : {decision: answer === 'allow' ? 'accept' : 'decline'};
        rpc.send({id: message.id, result});
        return;
      }
      rpc.send({id: message.id, error: {code: -32601, message: `CodeOrbit 尚未提供 ${name} 的交互控件。请通过普通消息补充要求。`}});
    } catch (error) {
      rpc.send({id: message.id, error: {code: -32000, message: errorMessage(error)}});
    }
  }

  async close(): Promise<void> { if (this.connection) await (await this.connection).close(); this.connection = undefined; }
}
