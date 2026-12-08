import { permittedCommand } from '../core/permissions.js';
import { query, listSessions, getSessionInfo, type SDKUserMessage, type Query, type Options } from '@anthropic-ai/claude-agent-sdk';
import type { Adapter, RunContext, SessionPage, ModelCatalog, NativeCommand, NativeInspection, QuotaSnapshot, TokenUsage } from '../core/types.js';
import type { WorkerConfig } from '../config/index.js';
import { childEnvironment } from '../config/index.js';
import { deferred, id, errorMessage } from '../core/util.js';
import { numeric, sumUsage } from '../core/usage.js';

function tokens(value: any): TokenUsage | undefined {
  if (!value) return undefined;
  return {inputTokens: numeric(value.input_tokens ?? value.inputTokens), outputTokens: numeric(value.output_tokens ?? value.outputTokens), cachedInputTokens: numeric(value.cache_read_input_tokens ?? value.cacheReadInputTokens), cacheWriteTokens: numeric(value.cache_creation_input_tokens ?? value.cacheCreationInputTokens), reasoningTokens: numeric(value.thinkingTokens), costUsd: numeric(value.costUSD)};
}
const excludedCommands = new Set(['model', 'effort', 'clear', 'new', 'resume', 'fork', 'exit', 'quit', 'login', 'logout', 'usage-credits', 'extra-usage', 'autocompact', 'agents', 'color', 'heapdump', 'mcp', 'import', 'goal', '__remote-workflow', 'workflow-launch-exec']);

export class ClaudeAdapter implements Adapter {
  constructor(private config: WorkerConfig['claude'], private sdk = {query, listSessions, getSessionInfo}) {}
  private async probe<T>(cwd: string, read: (conversation: Query) => Promise<T>): Promise<T> {
    const finished = deferred<void>();
    async function* input(): AsyncGenerator<SDKUserMessage> { await finished.promise; }
    const conversation = this.sdk.query({prompt: input(), options: {cwd, pathToClaudeCodeExecutable: this.config.command, env: childEnvironment(), persistSession: false, model: this.config.model, settingSources: ['user', 'project', 'local'], tools: [], permissionMode: 'dontAsk', strictMcpConfig: true, mcpServers: {}, settings: {disableAllHooks: true}}});
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([read(conversation), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Claude 元数据查询超时。')), 25000); })]); }
    finally { clearTimeout(timer); finished.resolve(); conversation.close(); }
  }
  async models(cwd: string): Promise<ModelCatalog> {
    return this.probe(cwd, async conversation => ({models: (await conversation.supportedModels()).map(model => ({id: model.value, name: model.displayName, description: model.description, efforts: model.supportedEffortLevels ?? []})), defaults: {model: this.config.model ?? 'default'}}));
  }
  async commands(cwd: string): Promise<NativeCommand[]> {
    return this.probe(cwd, async conversation => (await conversation.supportedCommands()).filter(c => !excludedCommands.has(c.name)).map(c => ({name: c.name, description: c.description, acceptsArguments: true})));
  }
  async inspect(cwd: string): Promise<NativeInspection> {
    try {
      return await this.probe(cwd, async conversation => {
        const data = await conversation.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({skipBehaviors: true});
        const windows: QuotaSnapshot['windows'] = [];
        for (const [name, value] of Object.entries(data.rate_limits ?? {})) {
          if (!value || name === 'extra_usage' || name === 'model_scoped') continue;
          const v = value as {utilization?: number; resets_at?: string};
          windows.push({name, usedPercent: numeric(v.utilization), resetsAt: v.resets_at ? Date.parse(v.resets_at) || undefined : undefined});
        }
        for (const value of data.rate_limits?.model_scoped ?? []) windows.push({name: value.display_name, usedPercent: numeric(value.utilization), resetsAt: value.resets_at ? Date.parse(value.resets_at) || undefined : undefined});
        const extra = data.rate_limits?.extra_usage;
        if (extra) windows.push({name: '额外用量', usedPercent: numeric(extra.utilization), status: extra.is_enabled ? 'enabled' : 'disabled'});
        return {quota: {windows, observedAt: Date.now(), note: windows.length ? undefined : data.rate_limits_available ? '原生接口未返回可用的配额窗口。' : '当前登录方式未提供订阅额度。'}};
      });
    } catch (error) { return {quota: {windows: [], observedAt: Date.now(), note: `Claude 额度接口不可用：${errorMessage(error)}`}}; }
  }
  async create(): Promise<string> { return id(); }

  async resume(cwd: string, sessionId: string): Promise<void> {
    const session = await this.sdk.getSessionInfo(sessionId, {dir: cwd});
    if (!session) throw new Error('找不到所选 Claude 会话。');
    if (session.cwd && session.cwd !== cwd) throw new Error(`会话目录为 ${session.cwd}。`);
  }

  async list(cwd: string, cursor?: string): Promise<SessionPage> {
    const offset = Number(cursor ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('历史分页参数无效。');
    const sessions = await this.sdk.listSessions({dir: cwd, includeWorktrees: false, limit: 21, offset});
    return {sessions: sessions.slice(0, 20).map(s => ({id: s.sessionId, title: s.summary, cwd: s.cwd ?? cwd, updatedAt: s.lastModified})), cursor: sessions.length > 20 ? String(offset + 20) : undefined};
  }

  async run(context: RunContext): Promise<void> {
    if (context.permissionMode === 'unattended') throw new Error('自动权限目前仅支持 Codex。');
    if (context.signal.aborted) { context.emit({type: 'done', status: 'cancelled'}); return; }
    if (context.nativeCommand && !permittedCommand(context.permissionMode, 'claude', context.nativeCommand.name)) throw new Error('只读模式仅支持 compact 原生命令。');
    if (context.permissionMode === 'read-only' && !context.nativeCommand && /^\s*\//.test(context.input)) throw new Error('只读模式请通过 /agent command 执行受支持的内部命令。');
    if (context.nativeCommand && !(await this.commands(context.cwd)).some(c => c.name === context.nativeCommand!.name)) throw new Error('该 Claude 命令不在原生 SDK 的可用命令列表中。');
    const sessionId = context.sessionId ?? id();
    const stored = await this.sdk.getSessionInfo(sessionId, {dir: context.cwd});
    const finished = deferred<void>();
    async function* inputs(): AsyncGenerator<SDKUserMessage> {
      yield {type: 'user', message: {role: 'user', content: context.nativeCommand ? `/${context.nativeCommand.name}${context.nativeCommand.arguments ? ' ' + context.nativeCommand.arguments : ''}` : context.instructions ? [{type: 'text', text: context.input}, {type: 'text', text: context.instructions}] : context.input}, parent_tool_use_id: null, session_id: sessionId, uuid: context.requestId as NonNullable<SDKUserMessage['uuid']>};
      await finished.promise;
    }
    const conversation = this.sdk.query({prompt: inputs(), options: {
      cwd: context.cwd,
      pathToClaudeCodeExecutable: this.config.command,
      env: childEnvironment(),
      ...(stored ? {resume: sessionId} : {sessionId}),
      model: context.settings?.model ?? this.config.model,
      effort: context.settings?.effort as Options['effort'],
      permissionMode: context.permissionMode === 'yolo' ? 'bypassPermissions' : context.permissionMode === 'approval' ? 'default' : context.permissionMode === 'read-only' ? 'dontAsk' : this.config.permissionMode,
      allowDangerouslySkipPermissions: context.permissionMode === 'yolo',
      settingSources: ['user', 'project', 'local'],
      ...(context.permissionMode === 'read-only' ? {
        tools: ['Read', 'Glob', 'Grep'], allowedTools: ['Read', 'Glob', 'Grep'],
        disallowedTools: ['Bash', 'Write', 'Edit', 'NotebookEdit', 'Agent', 'Task', 'Skill', 'EnterWorktree', 'ExitPlanMode'],
        settingSources: [], strictMcpConfig: true, mcpServers: {}, skills: [],
        settings: {disableAllHooks: true},
      } : {}),
      includePartialMessages: true,
      canUseTool: async (tool, input, options) => {
        if (context.permissionMode === 'read-only') return ['Read', 'Glob', 'Grep'].includes(tool) ? {behavior: 'allow', updatedInput: input} : {behavior: 'deny', message: '此实例为只读模式。'};
        if (context.permissionMode === 'yolo') return {behavior: 'allow', updatedInput: input};
        const answer = await context.permission(options.toolUseID, `${tool}\n${JSON.stringify(input, null, 2)}`, [{id: 'allow', label: '允许本次'}, {id: 'deny', label: '拒绝'}]);
        return answer === 'allow' ? {behavior: 'allow', updatedInput: input} : {behavior: 'deny', message: '用户拒绝此操作。'};
      },
    }});
    const cancel = (): void => { void conversation.interrupt().catch(() => conversation.close()); };
    context.signal.addEventListener('abort', cancel);
    context.emit({type: 'session', id: sessionId});
    context.emit({type: 'started', id: context.requestId});
    if (context.signal.aborted) cancel();
    try {
      for await (const message of conversation) {
        if (message.type === 'system' && message.subtype === 'init') context.emit({type: 'settings', settings: {model: message.model, effort: message.effort ?? context.settings?.effort}});
        if (message.type === 'system' && message.subtype === 'local_command_output') context.emit({type: 'text', text: message.content + '\n'});
        if (message.type === 'rate_limit_event') {
          const info = message.rate_limit_info;
          context.emit({type: 'usage', usage: {observedAt: Date.now(), quota: {observedAt: Date.now(), windows: [{name: info.rateLimitType ?? '账号', usedPercent: info.utilization === undefined ? undefined : info.utilization * 100, resetsAt: info.resetsAt === undefined ? undefined : info.resetsAt * 1000, status: info.status}]}}});
        }
        if (message.type === 'stream_event' && message.event.type === 'content_block_delta' && message.event.delta.type === 'text_delta') {
          context.emit({type: 'text', text: message.event.delta.text});
        }
        if (message.type === 'assistant') {
          const info = message.context_usage;
          const report = message.usage_report;
          context.emit({type: 'usage', usage: {observedAt: Date.now(), model: message.message.model, contextTokens: info?.total_tokens, contextWindow: info?.raw_max_tokens,
            session: report ? {...sumUsage(Object.values(report.session.model_usage).map(tokens)), costUsd: report.session.total_cost_usd} : undefined,
            quota: report?.rate_limits?.limits ? {observedAt: Date.now(), windows: report.rate_limits.limits.map(limit => ({name: limit.scope?.model?.display_name ?? limit.kind, usedPercent: limit.percent, resetsAt: limit.resets_at ? Date.parse(limit.resets_at) : undefined, status: limit.severity}))} : undefined}});
          for (const part of message.message.content) if (part.type === 'tool_use') context.emit({type: 'tool', text: part.name});
        }
        if (message.type === 'result') {
          const models = Object.entries(message.modelUsage ?? {});
          context.emit({type: 'usage', usage: {turn: {...tokens(message.usage), costUsd: numeric(message.total_cost_usd)}, contextWindow: models.length === 1 ? numeric(models[0]![1].contextWindow) : undefined, observedAt: Date.now()}});
          if (message.subtype === 'success') {
            if (message.is_error) context.emit({type: 'done', status: 'failed', error: message.result});
            else {
              if (message.result) context.emit({type: 'text', text: message.result, replace: true});
              context.emit({type: 'done', status: 'succeeded'});
            }
          } else context.emit({type: 'done', status: context.signal.aborted ? 'cancelled' : 'failed', error: message.errors.join('\n')});
          return;
        }
      }
      context.emit({type: 'done', status: context.signal.aborted ? 'cancelled' : 'failed', error: context.signal.aborted ? undefined : 'Claude 连接结束，执行结果需要核对。'});
    } finally {
      finished.resolve();
      context.signal.removeEventListener('abort', cancel);
      conversation.close();
    }
  }
  async close(): Promise<void> {}
}
