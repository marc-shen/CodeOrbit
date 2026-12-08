import { assembleFile, filesSchema, readFileChunk } from './files.js';
import { attachmentPrompt, type ReceivedFile } from './uploads.js';
import type { ChannelRouting } from '../bot/routing.js';
import { EventEmitter } from 'node:events';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config/index.js';
import { storageIdentity, workerConfig } from '../config/index.js';
import { Store } from '../store/store.js';
import { createAdapter } from '../adapters/index.js';
import type { ExecutionHandle, Executor } from '../execution/runner.js';
import { HostExecutor } from '../hosts/executor.js';
import { HostRegistry } from '../hosts/registry.js';
import { stopOwnedGroup } from '../execution/process.js';
import { id, errorMessage, projectPath, SerialQueue } from './util.js';
import { hasActiveWriter, SessionBusyError } from './errors.js';
import { permissionModeSchema, permissionLabel, permittedCommand, type PermissionMode } from './permissions.js';
import { mergeUsage, sumUsage } from './usage.js';
import { TaskManager } from '../tasks/manager.js';
import type { BackgroundTask } from './types.js';
import type { ModelCatalog, ModelSettings, NativeCommand, NativeInspection, PreparedInput } from './types.js';
import { finishedStates, type Adapter, type Agent, type AgentEvent, type Backend, type Binding, type Project, type Run, type Selection, type SessionPage } from './types.js';

export interface Input {
  sourceId: string;
  userId: string;
  channelId: string;
  text: string;
  messageId?: string;
  agentName?: string;
  replyMessageId?: string;
  replyToAgent?: boolean;
  quote?: string;
}

export class Service extends EventEmitter {
  readonly tasks = new TaskManager(this);
  routing?: ChannelRouting;
  get deviceName(): string { return this.config.deviceName ?? `device-${this.hosts.owner.slice(0, 8)}`; }
  isDevice(name: string): boolean { return name === this.deviceName || name === this.hosts.owner; }
  async requireChannel(channelId: string): Promise<void> {
    if (this.config.discord.enabled && (!this.routing || !await this.routing.owns(channelId))) throw new Error('频道未绑定到当前设备，请使用 /project bind host:设备名 path:路径。');
  }
  readonly commands = new SerialQueue();
  private adapters = new Map<string, Adapter>();
  readonly hosts: HostRegistry;
  private handles = new Map<string, ExecutionHandle>();
  private launches = new Map<string, Promise<void>>();
  private pumping = false;
  private stopped = true;
  private timer?: NodeJS.Timeout;
  private executor: Executor;
  private catalogs = new Map<string, {expires: number; value: Promise<ModelCatalog>}>();
  private commandCatalogs = new Map<string, {expires: number; value: Promise<NativeCommand[]>}>();

  constructor(readonly config: Config, readonly store: Store, executor?: Executor, private adapterFactory?: (backend: Backend) => Adapter) {
    super();
    this.hosts = new HostRegistry(store);
    this.executor = executor ?? new HostExecutor(config, this.hosts, store);
  }

  adapter(backend: Backend, hostId = 'local'): Adapter {
    if (this.config.discord.enabled && hostId !== 'local') throw new Error('Discord 网关不再通过 SSH 访问其他设备。');
    const key = `${hostId}:${backend}`;
    let adapter = this.adapters.get(key);
    if (!adapter) {
      adapter = hostId === 'local' ? this.adapterFactory?.(backend) ?? createAdapter(backend, workerConfig(this.config)) : this.hosts.adapter(hostId, backend);
      this.adapters.set(key, adapter);
    }
    return adapter;
  }

  binding(channelId: string): Binding {
    const binding = this.store.all('bindings').find(b => b.channelId === channelId && b.active);
    if (!binding) throw new Error('频道尚未绑定项目，请使用 /project bind。');
    return binding;
  }

  project(id: string): Project {
    const project = this.store.get('projects', id);
    if (!project) throw new Error('项目记录不存在。');
    return project;
  }

  async ensureProject(path: string, hostId = 'local'): Promise<Project> {
    if (this.config.discord.enabled && hostId !== 'local') throw new Error('Discord 网关只在本机执行任务，请到目标设备绑定频道。');
    const canonical = hostId === 'local' ? await projectPath(path) : await this.hosts.call<string>(hostId, 'node.path', {path});
    return this.store.transaction(() => {
      const existing = this.store.all('projects').find(p => p.path === canonical && (p.hostId ?? 'local') === hostId);
      return existing ?? this.store.put('projects', {id: id(), hostId, path: canonical, displayPath: path, concurrency: 'serial', limit: this.config.parallelLimit});
    });
  }

  async bind(channelId: string, guildId: string, path: string, hostId = 'local'): Promise<Binding> {
    const project = await this.ensureProject(path, hostId);
    return this.store.transaction(() => {
      const current = this.store.all('bindings').find(b => b.channelId === channelId && b.active);
      if (current?.projectId === project.id) return current;
      if (current) this.store.put('bindings', {...current, active: false});
      return this.store.put('bindings', {id: id(), channelId, guildId, projectId: project.id, active: true, createdAt: Date.now()});
    });
  }

  unbind(channelId: string): void {
    const binding = this.binding(channelId);
    this.store.put('bindings', {...binding, active: false});
  }

  concurrency(channelId: string, mode: 'serial' | 'parallel'): Project {
    const project = this.project(this.binding(channelId).projectId);
    this.store.put('projects', {...project, concurrency: mode});
    this.wake();
    return this.project(project.id);
  }

  agents(channelId: string): Agent[] {
    const binding = this.binding(channelId);
    return this.store.all('agents').filter(a => a.channelId === channelId && a.projectId === binding.projectId);
  }

  targetAgent(channelId: string, name?: string): Agent {
    const binding = this.binding(channelId);
    const agent = this.agents(channelId).find(a => name ? a.name === name || a.id === name : a.id === binding.defaultAgentId);
    if (!agent) throw new Error(name ? '找不到当前项目中的指定实例。' : '请先开启或选择默认实例。');
    return agent;
  }

  async modelInfo(channelId: string, name?: string, refresh = false) {
    const agent = this.targetAgent(channelId, name);
    const project = this.project(agent.projectId), cwd = project.path;
    const key = `${project.hostId ?? 'local'}:${agent.backend}:${cwd}`;
    let catalog = this.catalogs.get(key);
    if (refresh || !catalog || catalog.expires < Date.now()) {
      const adapter = this.adapter(agent.backend, project.hostId);
      if (!adapter.models) throw new Error('该后端未提供模型列表。');
      const value = adapter.models(cwd).catch(error => { this.catalogs.delete(key); throw error; });
      catalog = {value, expires: Date.now() + 60000}; this.catalogs.set(key, catalog);
    }
    return {agent, catalog: await catalog.value};
  }

  async setModel(channelId: string, name: string | undefined, settings: ModelSettings, reset = false): Promise<Agent> {
    if (reset && (settings.model || settings.effort)) throw new Error('reset 不能与模型或强度设置同时使用。');
    const binding = this.binding(channelId);
    const {agent, catalog} = await this.modelInfo(channelId, name);
    const current = this.select(channelId, agent.id, binding.id);
    const modelId = reset ? catalog.defaults.model : settings.model ?? current.settings?.model ?? current.observedSettings?.model ?? catalog.defaults.model;
    const model = catalog.models.find(m => m.id === modelId);
    if (!model) throw new Error('模型不在当前后端的可用列表中，请先查看 /model。');
    const changed = reset || settings.model !== undefined && settings.model !== current.settings?.model;
    const effort = reset ? catalog.defaults.effort ?? model.defaultEffort : settings.effort === 'default' ? model.defaultEffort : settings.effort ?? (changed ? model.defaultEffort : current.settings?.effort);
    if (effort && !model.efforts.includes(effort)) throw new Error(`该模型支持的思考强度/变体：${model.efforts.join('、') || '无'}。`);
    return this.store.put('agents', {...current, settings: {model: model.id, ...(effort ? {effort} : {})}});
  }

  async modelSelection(channelId: string, name?: string, cursor = '0'): Promise<Selection> {
    const binding = this.binding(channelId);
    const {agent, catalog} = await this.modelInfo(channelId, name);
    this.select(channelId, agent.id, binding.id);
    const offset = Number(cursor);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('模型分页参数无效。');
    return this.store.put('selections', {id: id(), channelId, bindingId: binding.id, type: 'models', agentId: agent.id, createdAt: Date.now(),
      entries: catalog.models.slice(offset, offset + 20).map(m => ({id: m.id, label: m.name, description: `${m.id} · ${m.efforts.join('/') || '默认强度'}`})), nextCursor: offset + 20 < catalog.models.length ? String(offset + 20) : undefined});
  }

  async chooseModel(channelId: string, selectionId: string, index: number): Promise<Agent> {
    const selection = this.store.get('selections', selectionId);
    if (!selection || selection.type !== 'models' || selection.channelId !== channelId || !selection.agentId || !selection.entries[index]) throw new Error('模型选择器已失效。');
    const agent = this.select(channelId, selection.agentId, selection.bindingId);
    return this.setModel(channelId, agent.id, {model: selection.entries[index]!.id});
  }

  async nativeCommands(channelId: string, name?: string): Promise<{agent: Agent; commands: NativeCommand[]}> {
    const agent = this.targetAgent(channelId, name), project = this.project(agent.projectId), adapter = this.adapter(agent.backend, project.hostId);
    const cwd = project.path, key = `${project.hostId ?? 'local'}:${agent.backend}:${cwd}`;
    let cached = this.commandCatalogs.get(key);
    if (!cached || cached.expires < Date.now()) {
      const value = (adapter.commands?.(cwd) ?? Promise.resolve([])).catch(error => { this.commandCatalogs.delete(key); throw error; });
      cached = {value, expires: Date.now() + 60000}; this.commandCatalogs.set(key, cached);
    }
    return {agent, commands: (await cached.value).filter(command => permittedCommand(agent.permissionMode, agent.backend, command.name))};
  }

  async nativeCommand(input: {channelId: string; agentName?: string; name: string; arguments?: string; sourceId: string; userId: string}): Promise<Run> {
    const existing = this.store.all('runs').find(r => r.sourceId === input.sourceId); if (existing) return existing;
    const binding = this.binding(input.channelId);
    const {agent, commands} = await this.nativeCommands(input.channelId, input.agentName);
    const name = input.name.trim().replace(/^\//, '');
    const command = commands.find(c => c.name === name);
    if (!command) throw new Error('该原生命令不受支持。请查看 /agent commands；模型使用 /model，用量使用 /usage。');
    if (input.arguments?.trim() && !command.acceptsArguments) throw new Error('该原生命令不接受参数。');
    const selected = this.select(input.channelId, agent.id, binding.id);
    if (name === 'compact' && !selected.nativeSessionId) throw new Error('请先发送一轮消息，再压缩已有会话。');
    return this.enqueue({sourceId: input.sourceId, userId: input.userId, channelId: input.channelId, bindingId: binding.id, projectId: agent.projectId, cwd: this.project(agent.projectId).path,
      agentId: agent.id, nativeSessionId: selected.nativeSessionId, kind: 'agent', input: `/${name}${input.arguments ? ' ' + input.arguments : ''}`, settings: {...selected.settings}, permissionMode: selected.permissionMode, nativeCommand: {name, arguments: input.arguments?.trim() ?? ''}});
  }

  async usage(channelId: string, name?: string, runId?: string) {
    const requestedRun = runId ? this.getRun(runId, channelId) : undefined;
    if (requestedRun && !requestedRun.agentId) throw new Error('shell 任务没有模型用量。');
    const agent = requestedRun ? this.store.get('agents', requestedRun.agentId!) : this.targetAgent(channelId, name);
    if (!agent || agent.channelId !== channelId) throw new Error('找不到该任务所属的实例。');
    let native: NativeInspection = {};
    let inspectionError: string | undefined;
    try { const project = this.project(agent.projectId); native = await this.adapter(agent.backend, project.hostId).inspect?.(project.path, requestedRun ? undefined : agent.nativeSessionId) ?? {}; }
    catch (error) { inspectionError = errorMessage(error); }
    const current = this.store.get('agents', agent.id)!;
    const runs = this.store.all('runs').filter(r => r.agentId === agent.id && (!agent.nativeSessionId || r.nativeSessionId === agent.nativeSessionId));
    const latest = requestedRun ?? runs.at(-1);
    const measured = runs.filter(r => r.usage?.turn && Object.values(r.usage.turn).some(v => typeof v === 'number'));
    const session = native.usage ? mergeUsage(current.usage, native.usage) : current.usage;
    return {agent: current, latest: latest ? {id: latest.id, number: latest.number, state: latest.state, usage: latest.usage, settings: latest.observedSettings ?? latest.settings} : undefined, session, recordedTotals: sumUsage(measured.map(r => r.usage?.turn)), recordedRuns: measured.length, totalRuns: runs.length,
      quota: native.quota ?? current.usage?.quota, inspectionError};
  }

  private select(channelId: string, agentId: string, bindingId?: string): Agent {
    const binding = this.binding(channelId);
    if (bindingId && binding.id !== bindingId) throw new Error('项目绑定已经变化，请重新打开选择器。');
    const agent = this.store.get('agents', agentId);
    if (!agent || agent.channelId !== channelId || agent.projectId !== binding.projectId) throw new Error('该实例属于其他项目或频道。');
    if (agent.state !== 'ready') throw new Error(`实例尚未就绪 (${agent.state}) ${agent.error ?? ''}`);
    return agent;
  }

  switch(channelId: string, agentId: string, bindingId?: string): Agent {
    return this.store.transaction(() => {
      const agent = this.select(channelId, agentId, bindingId);
      const binding = this.binding(channelId);
      this.store.put('bindings', {...binding, defaultAgentId: agent.id});
      return agent;
    });
  }

  async startAgent(channelId: string, backend: Backend, name?: string, nativeSessionId?: string, requestId = id(), permissionMode?: PermissionMode): Promise<Agent> {
    permissionModeSchema.optional().parse(permissionMode);
    if (permissionMode === 'unattended' && backend !== 'codex') throw new Error('自动权限目前仅支持 Codex。');
    const previous = this.store.get('operations', requestId);
    if (previous) {
      const agent = this.store.get('agents', previous.agentId)!;
      if (previous.state === 'failed') throw new Error(previous.error ?? '原操作失败，请使用新请求重试。');
      if (previous.state === 'pending') throw new Error('该管理操作尚未完成，请稍后查看实例状态。');
      return agent;
    }
    const binding = this.binding(channelId);
    const project = this.project(binding.projectId);
    const identity = project.hostId && project.hostId !== 'local' ? `${this.hosts.get(project.hostId).workerId}:${this.hosts.get(project.hostId).storage[backend]}` : storageIdentity(backend, this.config);
    if (nativeSessionId) {
      const existing = this.store.all('agents').find(a => a.backend === backend && a.storageIdentity === identity && a.nativeSessionId === nativeSessionId && a.state !== 'failed');
      if (existing) {
        if (permissionMode !== undefined && permissionMode !== existing.permissionMode) throw new Error(`该会话已按${permissionLabel(existing.permissionMode)}打开，不能通过恢复修改权限。请创建独立会话。`);
        if (existing.channelId !== channelId) throw new Error(`会话已在频道 ${existing.channelId} 的 ${existing.name} 中打开。`);
        if (existing.state === 'reconciling' || existing.state === 'blocked') {
          if (this.store.all('runs').some(r => r.agentId === existing.id && r.holdsSlot)) throw new Error('旧执行仍需核对，请先使用任务上的核对按钮。');
          this.store.put('agents', {...existing, state: 'resuming'});
          try { await this.adapter(backend, project.hostId).resume(project.path, nativeSessionId); }
          catch (error) {
            this.store.put('agents', {...existing, state: error instanceof SessionBusyError ? 'blocked' : 'reconciling', error: errorMessage(error), errorCode: error instanceof SessionBusyError ? 'session_busy' : undefined});
            if (error instanceof SessionBusyError) error.agentId = existing.id;
            throw error;
          }
          this.store.put('agents', {...existing, state: 'ready', error: undefined, errorCode: undefined});
          for (const operation of this.store.all('operations').filter(o => o.agentId === existing.id && o.state === 'pending')) this.store.put('operations', {...operation, state: 'complete'});
          this.wake();
          return this.switch(channelId, existing.id, binding.id);
        }
        if (existing.state !== 'ready') throw new Error(`会话正在 ${existing.state}，请稍后查看。`);
        return this.switch(channelId, existing.id, binding.id);
      }
    }
    // An omitted mode on imported history preserves native behavior; fresh instances default to read-only.
    permissionMode ??= nativeSessionId ? undefined : 'read-only';
    const agent = this.store.transaction(() => {
      const label = name?.trim().normalize('NFC') || String(this.store.next(`agent:${channelId}:${backend}`));
      if (/[>\r\n]/.test(label) || label.length > 70) throw new Error('实例名字需要在 70 字符内，且避开 > 和换行。');
      const fullName = `${backend}-${label}`;
      if (this.store.all('agents').some(a => a.channelId === channelId && a.name === fullName)) throw new Error(`实例名 ${fullName} 已存在，请选择另一个名字。`);
      const agent = this.store.put('agents', {id: id(), channelId, projectId: project.id, backend, name: fullName, storageIdentity: identity, nativeSessionId, permissionMode, state: nativeSessionId ? 'resuming' : 'preparing', createdAt: Date.now()});
      this.store.put('operations', {id: requestId, bindingId: binding.id, agentId: agent.id, state: 'pending'});
      return agent;
    });
    try {
      if (permissionMode && project.hostId && project.hostId !== 'local') await this.hosts.requirePermissionMode(project.hostId, permissionMode);
      const adapter = this.adapter(backend, project.hostId);
      if (nativeSessionId) await adapter.resume(project.path, nativeSessionId);
      else nativeSessionId = await adapter.create(project.path);
      const ready: Agent = {...agent, nativeSessionId, state: 'ready'};
      this.store.transaction(() => {
        this.store.put('agents', ready);
        this.store.put('operations', {id: requestId, bindingId: binding.id, agentId: agent.id, state: 'complete'});
        const current = this.store.get('bindings', binding.id);
        if (current?.active) this.store.put('bindings', {...current, defaultAgentId: ready.id});
      });
      return ready;
    } catch (error) {
      const message = errorMessage(error);
      this.store.transaction(() => {
        this.store.put('agents', {...agent, state: error instanceof SessionBusyError ? 'blocked' : 'failed', error: message, errorCode: error instanceof SessionBusyError ? 'session_busy' : undefined});
        this.store.put('operations', {id: requestId, bindingId: binding.id, agentId: agent.id, state: 'failed', error: message});
      });
      if (error instanceof SessionBusyError) error.agentId = agent.id;
      throw error;
    }
  }

  async sessions(backend: Backend, path: string, cursor?: string, hostId = 'local'): Promise<SessionPage> {
    const canonical = hostId === 'local' ? await projectPath(path) : await this.hosts.call<string>(hostId, 'node.path', {path});
    return this.adapter(backend, hostId).list(canonical, cursor);
  }

  async selection(channelId: string, type: 'switch' | 'history', backend?: Backend, cursor?: string): Promise<Selection> {
    const binding = this.binding(channelId);
    let entries: Selection['entries'];
    let nextCursor: string | undefined;
    if (type === 'switch') {
      const offset = Number(cursor ?? 0);
      const agents = this.agents(channelId).filter(a => a.state === 'ready');
      entries = agents.slice(offset, offset + 20).map(a => ({id: a.id, label: a.name}));
      nextCursor = agents.length > offset + 20 ? String(offset + 20) : undefined;
    } else {
      if (!backend) throw new Error('需要选择工具类型。');
      const project = this.project(binding.projectId);
      const page = await this.sessions(backend, project.path, cursor, project.hostId);
      entries = page.sessions.map(s => ({id: s.id, label: s.title || s.id, description: new Date(s.updatedAt).toLocaleString('zh-CN')}));
      nextCursor = page.cursor;
    }
    const selection: Selection = {id: id(), channelId, bindingId: binding.id, type, backend, entries, nextCursor, createdAt: Date.now()};
    this.store.put('selections', selection);
    return selection;
  }

  async choose(channelId: string, selectionId: string, index: number, requestId: string): Promise<Agent> {
    const selection = this.store.get('selections', selectionId);
    const entry = selection?.entries[index];
    if (!selection || selection.type === 'models' || !entry || selection.channelId !== channelId) throw new Error('选择器记录无效，请重新打开。');
    if (this.binding(channelId).id !== selection.bindingId) throw new Error('绑定已经变化，请重新打开选择器。');
    if (selection.type === 'switch') return this.switch(channelId, entry.id, selection.bindingId);
    return this.startAgent(channelId, selection.backend!, undefined, entry.id, requestId);
  }

  send(input: Input): Run {
    const existing = this.store.all('runs').find(r => r.sourceId === input.sourceId);
    if (existing) return existing;
    return this.sendPrepared(this.prepareInput(input));
  }

  // Resolve routing/settings before asynchronous attachment downloads. A later
  // default switch must not move an already received message to another agent.
  prepareInput(input: Input, hasAttachments = false): PreparedInput {
    const binding = this.binding(input.channelId);
    const link = input.replyMessageId ? this.store.get('messages', input.replyMessageId) : undefined;
    const prefix = /^(codex|opencode|claude)-([^>\r\n]+)>[ \t]*/u.exec(input.text);
    const targetName = input.agentName ?? prefix?.[0].slice(0, prefix[0].indexOf('>')).normalize('NFC');
    let agent: Agent;
    if (targetName) {
      const named = this.agents(input.channelId).find(a => a.name === targetName);
      if (!named) throw new Error(`找不到 ${targetName}。可选实例 ${this.agents(input.channelId).map(a => a.name).join('、') || '暂无'}`);
      agent = this.select(input.channelId, named.id);
    } else if (link?.agentId) agent = this.select(input.channelId, link.agentId);
    else {
      if (input.replyToAgent && !link) throw new Error('原消息的会话关联缺失，请使用完整实例名点名。');
      if (!binding.defaultAgentId) {
        const blocked = this.agents(input.channelId).find(a => a.state === 'blocked');
        if (blocked) throw new Error(`${blocked.name} 尚未恢复，原会话仍被其他入口占用。释放原入口后，可在 /agent list 点击“重试恢复”。这条消息尚未提交给 agent。`);
        throw new Error('请先开启 agent、恢复历史或使用 /switch 选择实例。');
      }
      agent = this.select(input.channelId, binding.defaultAgentId);
    }
    let prompt = prefix ? input.text.slice(prefix[0].length) : input.text;
    if (!prompt.trim() && hasAttachments) prompt = '请查看我上传的文件，简要说明内容；如果需要进一步操作，请询问我的需求。';
    if (!prompt.trim()) throw new Error('请输入要发送的内容。');
    const quote = input.quote ?? link?.text;
    if (quote) prompt = `用户引用的消息\n${quote.slice(0, 16000)}\n\n用户的新消息\n${prompt}`;
    return {sourceId: input.sourceId, userId: input.userId, channelId: input.channelId, bindingId: binding.id, inputMessageId: input.messageId, projectId: binding.projectId, cwd: this.project(binding.projectId).path, agentId: agent.id, nativeSessionId: agent.nativeSessionId, kind: 'agent', deliverFiles: true, input: prompt, settings: {...agent.settings}, permissionMode: agent.permissionMode};
  }

  sendPrepared(input: PreparedInput, files: ReceivedFile[] = []): Run {
    const existing = this.store.all('runs').find(r => r.sourceId === input.sourceId);
    if (existing) return existing;
    this.select(input.channelId!, input.agentId!, input.bindingId);
    return this.enqueue({...input, inputFiles: files.length ? files : undefined, input: input.input + (files.length ? attachmentPrompt(files) : '')});
  }

  async shell(input: {sourceId: string; userId: string; command: string; channelId?: string; path?: string; hostId?: string}): Promise<Run> {
    const existing = this.store.all('runs').find(r => r.sourceId === input.sourceId);
    if (existing) return existing;
    if (!input.command.trim()) throw new Error('命令内容为空。');
    const binding = input.channelId ? this.binding(input.channelId) : undefined;
    const project = binding ? this.project(binding.projectId) : await this.ensureProject(input.path ?? '', input.hostId);
    if (binding && input.hostId && input.hostId !== (project.hostId ?? 'local')) throw new Error('host 与频道绑定的执行主机不一致。');
    return this.enqueue({sourceId: input.sourceId, userId: input.userId, channelId: input.channelId, bindingId: binding?.id, projectId: project.id, cwd: project.path, kind: 'shell', input: input.command});
  }

  sendFile(input: {channelId: string; path: string; sourceId: string; userId: string}): Run {
    const binding = this.binding(input.channelId), project = this.project(binding.projectId);
    if (!input.path.trim() || input.path.includes('\0')) throw new Error('需要提供有效文件路径。');
    return this.enqueue({channelId: input.channelId, sourceId: input.sourceId, userId: input.userId, bindingId: binding.id, projectId: project.id, cwd: project.path, kind: 'file', input: input.path, deliverFiles: true});
  }

  async fileData(runId: string, fileId: string): Promise<Buffer> {
    const run = this.getRun(runId);
    const file = filesSchema.parse(run.files ?? []).find(file => file.id === fileId);
    if (!file) throw new Error('找不到任务附件。');
    return assembleFile(file, async offset => run.hostId && run.hostId !== 'local'
      ? this.hosts.call<string>(run.hostId, 'node.file', {runId, fileId, offset})
      : readFileChunk(join(this.config.dataDir, 'runs', run.id), file, offset));
  }

  background(task: BackgroundTask, occurrenceId: string, attempt: number, input: string): Run {
    const sourceId = `task:${occurrenceId}:${attempt}`;
    const existing = this.store.all('runs').find(r => r.sourceId === sourceId);
    if (existing) return existing;
    return this.store.transaction(() => {
      const agent: Agent = {id: id(), channelId: task.channelId, projectId: task.projectId, backend: 'codex',
        name: `codex-task-${id().slice(0, 12)}`, storageIdentity: storageIdentity('codex', this.config),
        state: 'ready', settings: {...task.settings}, permissionMode: task.permissionMode, createdAt: Date.now()};
      this.store.put('agents', agent);
      return this.enqueue({sourceId, userId: task.userId, channelId: task.channelId, bindingId: task.bindingId,
        projectId: task.projectId, cwd: this.project(task.projectId).path, agentId: agent.id, kind: 'agent',
        taskId: task.id, occurrenceId, parentRunId: task.parentRunId, input, settings: {...task.settings},
        permissionMode: task.permissionMode, deliverFiles: true, deliveryMode: 'silent', presentation: task.presentation});
    });
  }

  notice(task: BackgroundTask, sourceId: string, output: string, now = Date.now()): Run {
    const existing = this.store.all('runs').find(r => r.sourceId === sourceId);
    if (existing) return existing;
    const run: Run = {id: id(), sourceId, number: this.store.next(`run:${task.channelId}`), userId: task.userId,
      channelId: task.channelId, bindingId: task.bindingId, projectId: task.projectId, cwd: this.project(task.projectId).path,
      agentId: task.parentAgentId, kind: 'agent', input: '', output, taskId: task.id, deliveryMode: 'final', presentation: task.presentation,
      state: 'succeeded', holdsSlot: false, generation: id(), createdAt: now, finishedAt: now};
    this.saveRun(run); return run;
  }

  private enqueue(fields: PreparedInput): Run {
    const run = this.store.transaction(() => {
      const existing = this.store.all('runs').find(r => r.sourceId === fields.sourceId);
      if (existing) return existing;
      const run: Run = {...fields, hostId: this.project(fields.projectId).hostId, id: id(), number: this.store.next(`run:${fields.channelId ?? 'cli'}`), state: 'queued', holdsSlot: false, generation: id(), output: '', createdAt: Date.now()};
      this.saveRun(run);
      return run;
    });
    this.wake();
    return run;
  }

  saveRun(run: Run): void {
    this.store.transaction(() => {
      this.store.put('runs', run);
      if (run.channelId && run.deliveryMode !== 'silent') {
        const box = this.store.get('outbox', run.id);
        this.store.put('outbox', {...box, id: run.id, runId: run.id, channelId: run.channelId, state: box?.state === 'delivery_uncertain' ? 'delivery_uncertain' : 'pending', revision: (box?.revision ?? 0) + 1, sentRevision: box?.sentRevision ?? 0, messageIds: box?.messageIds ?? [], updatedAt: Date.now(), attemptedPart: box?.attemptedPart, completionMessageId: box?.completionMessageId, attemptedCompletion: box?.attemptedCompletion});
      }
    });
    this.emit('run', run);
  }

  getRun(value: string, channelId?: string): Run {
    const run = this.store.get('runs', value) ?? this.store.all('runs').find(r => channelId && r.channelId === channelId && String(r.number) === value);
    if (!run || (channelId && run.channelId !== channelId)) throw new Error('找不到该任务。');
    return run;
  }

  cancel(options: {channelId?: string; runId?: string; agentName?: string; all?: boolean}): Run[] {
    if (options.runId && (options.agentName || options.all)) throw new Error('任务编号与实例取消选项只能选一种。');
    let targets: Run[];
    if (options.runId) targets = [this.getRun(options.runId, options.channelId)];
    else {
      if (!options.channelId) throw new Error('需要任务编号或频道。');
      const binding = this.binding(options.channelId);
      const agent = options.agentName ? this.agents(options.channelId).find(a => a.name === options.agentName) : this.store.get('agents', binding.defaultAgentId ?? '');
      if (!agent) throw new Error('请选择要取消的实例。');
      const pending = this.store.all('runs').filter(r => r.agentId === agent.id && !finishedStates.has(r.state));
      const current = pending.find(r => r.holdsSlot) ?? pending[0];
      targets = options.all ? pending : current ? [current] : [];
    }
    this.store.transaction(() => {
      for (const run of targets) {
        if (finishedStates.has(run.state)) continue;
        const next: Run = {...run, state: run.holdsSlot ? 'cancelling' : 'cancelled', finishedAt: run.holdsSlot ? undefined : Date.now()};
        this.saveRun(next);
        for (const p of this.store.all('permissions').filter(p => p.runId === run.id && p.state === 'pending')) {
          this.store.put('permissions', {...p, state: 'cancelled'});
          this.handles.get(run.id)?.answer(p.nativeId, 'deny');
        }
        this.handles.get(run.id)?.cancel();
      }
    });
    this.wake();
    return targets.map(r => this.store.get('runs', r.id)!);
  }

  answer(permissionId: string, choice: string, channelId?: string): void {
    const permission = this.store.get('permissions', permissionId);
    if (!permission) throw new Error('权限请求不存在。');
    const run = this.getRun(permission.runId, channelId);
    if (permission.state !== 'pending') throw new Error(`权限请求已经 ${permission.state}。`);
    if (run.generation !== permission.generation || run.state === 'cancelling' || finishedStates.has(run.state)) throw new Error('该权限请求已失效。');
    if (!permission.choices.some(c => c.id === choice)) throw new Error('权限选项无效。');
    const handle = this.handles.get(run.id);
    if (!handle) throw new Error('工作连接尚未恢复，请先核对任务状态。');
    this.store.transaction(() => {
      this.store.put('permissions', {...permission, state: 'answered', answer: choice});
      const others = this.store.all('permissions').some(p => p.runId === run.id && p.id !== permissionId && p.state === 'pending');
      this.saveRun({...run, state: others ? 'waiting_permission' : 'running'});
    });
    handle.answer(permission.nativeId, choice);
  }

  withdraw(runId: string, channelId?: string): void {
    const run = this.getRun(runId, channelId);
    if (!finishedStates.has(run.state) || run.holdsSlot) throw new Error('请先结束任务后撤回回复。');
    this.saveRun({...run, withdrawn: true});
  }

  retryDelivery(runId: string, channelId?: string): void {
    const run = this.getRun(runId, channelId);
    const box = this.store.get('outbox', run.id);
    if (box) this.store.put('outbox', {...box, state: 'pending', attemptedPart: undefined, attemptedCompletion: undefined, attemptedForum: undefined, updatedAt: 0});
  }

  private event(runId: string, generation: string, event: AgentEvent): void {
    const run = this.store.get('runs', runId);
    if (!run || run.generation !== generation || !run.holdsSlot) return;
    if (event.type === 'remote') {
      const remote = event.snapshot.run;
      if (remote.id !== runId) throw new Error('远端返回了其他任务的状态。');
      const state = run.state === 'cancelling' && !finishedStates.has(remote.state) ? 'cancelling' : remote.state === 'queued' ? 'starting' : remote.state;
      this.saveRun({...run, state, files: filesSchema.parse(remote.files ?? []), fileErrors: remote.fileErrors, output: remote.output, outputTruncated: remote.outputTruncated, usage: remote.usage, observedSettings: remote.observedSettings, activity: remote.activity, error: remote.error, exitCode: remote.exitCode, nativeSessionId: remote.nativeSessionId, nativeRunId: remote.nativeRunId, finishedAt: remote.finishedAt, remoteSettled: finishedStates.has(remote.state) && !remote.holdsSlot});
      if (run.agentId) {
        const agent = this.store.get('agents', run.agentId)!;
        this.store.put('agents', {...agent, ...event.snapshot.agent, nativeSessionId: remote.nativeSessionId ?? agent.nativeSessionId, usage: remote.usage ?? agent.usage, observedSettings: remote.observedSettings ?? agent.observedSettings});
      }
      for (const permission of event.snapshot.permissions) {
        const previous = this.store.all('permissions').find(p => p.runId === runId && p.nativeId === permission.nativeId && p.generation === generation);
        if (!previous) this.store.put('permissions', {...permission, id: id(), runId, generation});
        else if (previous.state === 'pending' && permission.state !== 'pending') this.store.put('permissions', {...previous, state: permission.state, answer: permission.answer});
      }
    } else if (event.type === 'files') {
      if (run.state === 'cancelling' || finishedStates.has(run.state)) return;
      this.saveRun({...run, files: filesSchema.parse(event.files), fileErrors: event.errors});
    } else if (event.type === 'usage') {
      const usage = mergeUsage(run.usage, event.usage);
      this.saveRun({...run, usage});
      if (run.agentId) { const agent = this.store.get('agents', run.agentId)!; this.store.put('agents', {...agent, usage: mergeUsage(agent.usage, event.usage)}); }
    } else if (event.type === 'settings') {
      this.saveRun({...run, observedSettings: event.settings});
      if (run.agentId) { const agent = this.store.get('agents', run.agentId)!; this.store.put('agents', {...agent, observedSettings: event.settings}); }
    } else if (event.type === 'text') {
      if (run.state === 'cancelling' || finishedStates.has(run.state)) return;
      const output = event.replace ? event.text : run.output + event.text;
      this.saveRun({...run, output: output.slice(-this.config.maxOutputChars), outputTruncated: output.length > this.config.maxOutputChars || run.outputTruncated});
    } else if (event.type === 'session') {
      if (run.agentId) {
        const agent = this.store.get('agents', run.agentId)!;
        this.store.put('agents', {...agent, nativeSessionId: event.id});
      }
      this.saveRun({...run, nativeSessionId: event.id});
    } else if (event.type === 'started') {
      this.saveRun({...run, nativeRunId: event.id, state: run.state === 'cancelling' ? 'cancelling' : 'running'});
    } else if (event.type === 'permission') {
      if (run.state === 'cancelling' || finishedStates.has(run.state)) { this.handles.get(run.id)?.answer(event.id, 'deny'); return; }
      const existing = this.store.all('permissions').find(p => p.runId === run.id && p.generation === generation && p.nativeId === event.id);
      if (!existing) this.store.put('permissions', {id: id(), runId, generation, nativeId: event.id, description: event.description, choices: event.choices, state: 'pending'});
      this.saveRun({...run, state: 'waiting_permission'});
    } else if (event.type === 'tool' && !finishedStates.has(run.state)) {
      this.saveRun({...run, activity: event.text.slice(0, 1000)});
    } else if (event.type === 'done') {
      if (event.errorCode === 'session_busy' && run.agentId) {
        const agent = this.store.get('agents', run.agentId)!;
        this.store.put('agents', {...agent, state: 'blocked', errorCode: 'session_busy', error: event.error});
      }
      this.saveRun({...run, state: event.status, error: event.error, exitCode: event.exitCode, finishedAt: Date.now()});
    }
  }

  private wake(): void { if (!this.stopped) queueMicrotask(() => void this.pump().catch(error => this.emit('fault', error))); }

  private async pump(): Promise<void> {
    if (this.pumping || this.stopped) return;
    this.pumping = true;
    try {
      await this.tasks.tick();
      if (this.stopped) return;
      const runs = this.store.all('runs');
      const occupied = runs.filter(r => r.holdsSlot);
      for (const queued of runs.filter(r => r.state === 'queued')) {
        if (occupied.length >= this.config.maxConcurrentRuns) break;
        if (this.config.discord.enabled && queued.channelId) {
          if (!this.routing || !await this.routing.owns(queued.channelId, queued.bindingId)) continue;
          if (this.stopped || this.store.get('runs', queued.id)?.state !== 'queued') continue;
        }
        const project = this.project(queued.projectId);
        const limit = project.concurrency === 'serial' ? 1 : project.limit;
        if (occupied.filter(r => r.projectId === project.id).length >= limit) continue;
        if (queued.agentId && occupied.some(r => r.agentId === queued.agentId)) continue;
        const agent = queued.agentId ? this.store.get('agents', queued.agentId) : undefined;
        if (queued.agentId && agent?.state !== 'ready') continue;
        const run: Run = {...queued, nativeSessionId: agent?.nativeSessionId ?? queued.nativeSessionId, state: 'starting', holdsSlot: true, startedAt: Date.now()};
        this.saveRun(run);
        occupied.push(run);
        const launch = this.launch(run, agent);
        this.launches.set(run.id, launch);
        void launch.finally(() => this.launches.delete(run.id)).catch(error => this.emit('fault', error));
      }
    } finally { this.pumping = false; }
  }

  private async launch(run: Run, agent?: Agent): Promise<void> {
    let handle: ExecutionHandle | undefined;
    try {
      handle = await this.executor.prepare(run, agent, event => this.event(run.id, run.generation, event));
      this.handles.set(run.id, handle);
      this.store.put('runtimes', handle.runtime);
      const current = this.store.get('runs', run.id)!;
      this.saveRun({...current, runtimeId: handle.runtime.id});
      if (current.state === 'cancelling' || this.stopped && !handle.detach) handle.cancel();
      handle.begin();
      const exit = await handle.exited;
      this.handles.delete(run.id);
      if (exit.detached) return;
      this.store.put('runtimes', {...handle.runtime, state: 'exited'});
      const latest = this.store.get('runs', run.id)!;
      const completed = finishedStates.has(latest.state);
      const ended = await this.nativeEnded(latest);
      const state = !ended ? 'interrupted' : completed ? latest.state : latest.state === 'cancelling' ? 'cancelled' : 'interrupted';
      this.saveRun({...latest, state, holdsSlot: !ended, finishedAt: ended ? latest.finishedAt ?? Date.now() : undefined, error: !ended ? '原生执行状态尚未确认，请核对任务后继续。' : completed || state === 'cancelled' ? latest.error : `工作进程退出 (${exit.code ?? exit.signal})，可核对原生历史后继续。`});
      if (state === 'interrupted') this.pauseAgent(latest);
      for (const p of this.store.all('permissions').filter(p => p.runId === run.id && p.state === 'pending')) this.store.put('permissions', {...p, state: 'cancelled'});
    } catch (error) {
      if (handle) { handle.cancel(); await handle.exited; this.handles.delete(run.id); }
      const latest = this.store.get('runs', run.id)!;
      const ended = await this.nativeEnded(latest);
      this.saveRun({...latest, state: ended ? 'failed' : 'interrupted', holdsSlot: !ended, error: errorMessage(error), finishedAt: ended ? Date.now() : undefined});
      if (!ended || handle) this.pauseAgent(latest);
    } finally { this.wake(); }
  }

  private pauseAgent(run: Run): void {
    if (!run.agentId) return;
    const agent = this.store.get('agents', run.agentId)!;
    this.store.put('agents', {...agent, state: 'reconciling', error: '旧任务已中断，请从历史列表恢复后继续队列。'});
  }

  private async nativeEnded(run: Run): Promise<boolean> {
    if (run.hostId && run.hostId !== 'local') return run.remoteSettled === true;
    const agent = run.agentId ? this.store.get('agents', run.agentId) : undefined;
    if (agent?.backend !== 'opencode' || !this.config.opencode.url || !run.nativeSessionId) return true;
    try { return await this.adapter('opencode').reconcile?.(run.cwd, run.nativeSessionId, run.id) ?? false; }
    catch { return false; }
  }

  async recover(runId?: string): Promise<Run[]> {
    const runs = this.store.all('runs').filter(r => r.holdsSlot && (!runId || r.id === runId));
    for (let run of runs) {
      if (run.hostId && run.hostId !== 'local') {
        if (runId && run.state === 'interrupted') await this.hosts.call(run.hostId, 'node.recover', {runId: run.id});
        if (!this.handles.has(run.id) && !this.launches.has(run.id)) {
          const launch = this.launch(run, run.agentId ? this.store.get('agents', run.agentId) : undefined);
          this.launches.set(run.id, launch);
          void launch.finally(() => this.launches.delete(run.id)).catch(error => this.emit('fault', error));
        }
        continue;
      }
      if (this.handles.has(run.id) || this.launches.has(run.id)) continue;
      const runtime = run.runtimeId ? this.store.get('runtimes', run.runtimeId) : undefined;
      let ended = !runtime;
      let result: Extract<AgentEvent, {type: 'done'}> | undefined;
      if (runtime) {
        ended = await stopOwnedGroup(runtime.pid, runtime.identity, this.config.cancelGraceMs);
        if (ended) {
          const files = ['events.jsonl.1', 'events.jsonl'].map(name => join(runtime.directory, name)).filter(existsSync);
          if (files.length) {
            let output = '';
            let truncated = files.length > 1;
            for (const file of files) for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
              let event: AgentEvent;
              try { event = JSON.parse(line) as AgentEvent; } catch { continue; }
              if (event.type === 'text') {
                output = event.replace ? event.text : output + event.text;
                if (output.length > this.config.maxOutputChars) { truncated = true; output = output.slice(-this.config.maxOutputChars); }
              }
              if (event.type === 'session') run = {...run, nativeSessionId: event.id};
              if (event.type === 'started') run = {...run, nativeRunId: event.id};
              if (event.type === 'usage') run = {...run, usage: mergeUsage(run.usage, event.usage)};
              if (event.type === 'settings') run = {...run, observedSettings: event.settings};
              if (event.type === 'files') run = {...run, files: filesSchema.parse(event.files), fileErrors: event.errors};
              if (event.type === 'done') result = event;
            }
            run = {...run, output, outputTruncated: truncated};
            if (run.agentId && run.nativeSessionId) {
              const agent = this.store.get('agents', run.agentId)!;
              this.store.put('agents', {...agent, nativeSessionId: run.nativeSessionId, usage: run.usage ?? agent.usage, observedSettings: run.observedSettings ?? agent.observedSettings});
            }
          }
        }
        const resultPath = join(runtime.directory, 'result.json');
        if (existsSync(resultPath)) {
          try { result = JSON.parse(readFileSync(resultPath, 'utf8')) as typeof result; } catch { /* Retain uncertain state for a partial file. */ }
        }
        this.store.put('runtimes', {...runtime, state: ended ? 'exited' : 'unknown'});
      }
      ended = ended && await this.nativeEnded(run);
      const state = !ended ? 'interrupted' : result?.status ?? (finishedStates.has(run.state) ? run.state : 'interrupted');
      this.saveRun({...run, state, error: result?.error ?? (state === 'interrupted' ? '服务中断，已保存输入和输出，请核对原生历史后继续。' : run.error), exitCode: result?.exitCode ?? run.exitCode, holdsSlot: !ended, finishedAt: ended ? Date.now() : undefined});
      if (state === 'interrupted') this.pauseAgent(run);
      for (const p of this.store.all('permissions').filter(p => p.runId === run.id && p.state === 'pending')) this.store.put('permissions', {...p, state: 'cancelled'});
    }
    for (const operation of this.stopped ? this.store.all('operations').filter(o => o.state === 'pending') : []) {
      const agent = this.store.get('agents', operation.agentId);
      if (agent) {
        this.store.put('agents', {...agent, state: agent.nativeSessionId ? 'reconciling' : 'failed', error: '管理操作中断，请重试原生会话恢复或开启新实例。'});
        if (!agent.nativeSessionId) this.store.put('operations', {...operation, state: 'failed', error: '会话创建结果未知，请开启新实例。'});
      }
    }
    this.wake();
    return runs.map(r => this.store.get('runs', r.id)!);
  }

  async start(): Promise<void> {
    for (const agent of this.store.all('agents')) {
      if (agent.backend === 'codex' && agent.state === 'failed' && agent.nativeSessionId && hasActiveWriter(agent.error)) {
        this.store.put('agents', {...agent, state: 'blocked', errorCode: 'session_busy', error: new SessionBusyError('codex', agent.nativeSessionId).message});
      }
    }
    await this.recover();
    const cutoff = Date.now() - this.config.logRetentionDays * 86400000;
    for (const run of this.store.all('runs').filter(r => !r.holdsSlot && r.finishedAt && r.finishedAt < cutoff)) {
      const delivery = this.store.get('outbox', run.id);
      if (run.files?.length && delivery && (delivery.state !== 'sent' || delivery.revision !== delivery.sentRevision)) continue;
      rmSync(join(this.config.dataDir, 'runs', run.id), {recursive: true, force: true});
    }
    this.stopped = false;
    this.timer = setInterval(() => this.wake(), 1000);
    this.wake();
  }

  status(channelId?: string): unknown {
    const binding = channelId ? this.store.all('bindings').find(b => b.channelId === channelId && b.active) : undefined;
    return {
      binding, project: binding ? this.project(binding.projectId) : undefined,
      agents: this.store.all('agents').filter(a => !channelId || a.channelId === channelId),
      runs: this.store.all('runs').filter(r => !channelId || r.channelId === channelId).slice(-30),
      deliveryErrors: this.store.all('outbox').filter(o => o.error && (!channelId || o.channelId === channelId)).map(o => ({runId: o.runId, error: o.error})),
      uncertainDeliveries: this.store.all('outbox').filter(o => o.state === 'delivery_uncertain' && (!channelId || o.channelId === channelId)),
      tasks: this.store.all('tasks').filter(t => (!channelId || t.channelId === channelId) && t.state !== 'deleted'),
      hosts: [{id: this.deviceName, deviceId: this.hosts.owner, role: this.config.role ?? 'gateway'}, ...(!this.config.discord.enabled ? this.store.all('hosts') : [])],
    };
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.commands.drain();
    for (const run of this.store.all('runs').filter(r => r.holdsSlot && this.handles.has(r.id))) {
      const handle = this.handles.get(run.id)!;
      if (handle.detach) handle.detach(); else {
        if (run.taskId) this.saveRun({...run, stopReason: 'shutdown'});
        this.cancel({runId: run.id});
      }
    }
    await Promise.allSettled([...this.launches.values()]);
    await Promise.allSettled([...this.adapters.values()].map(a => a.close()));
    this.hosts.close();
  }
}
