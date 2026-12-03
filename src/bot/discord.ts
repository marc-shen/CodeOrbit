import {
  Client, Events, GatewayIntentBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
  AttachmentBuilder, ChannelType, MessageFlags, type ChatInputCommandInteraction, type Interaction, type MessageCreateOptions,
  type MessageEditOptions, type SendableChannels, type ButtonInteraction, type StringSelectMenuInteraction, type InteractionEditReplyOptions,
} from 'discord.js';
import type { Service } from '../core/service.js';
import type { Backend, Selection, InteractionRecord } from '../core/types.js';
import { finishedStates } from '../core/types.js';
import { errorMessage } from '../core/util.js';
import { Publisher, type MessageTransport, type Publication } from './publisher.js';
import { commands, helpText } from './commands.js';
import { stateLabels, splitText } from './format.js';
import { formatModel, formatUsage } from './management-format.js';
import { inspectDiscord } from './diagnostics.js';
import { SessionBusyError } from '../core/errors.js';
import { receiveDiscordAttachments, verifyReceivedFiles } from '../core/uploads.js';

import { permissionModeSchema, permissionLabel } from '../core/permissions.js';
import { DiscordRouting, OwnershipChangedError, type ChannelRouting } from './routing.js';

const agentStates = {preparing: '准备中', resuming: '恢复中', ready: '就绪', failed: '失败', reconciling: '待核对', blocked: '被其他入口占用'};
const resumeButton = (agentId: string, label = '重试恢复') => new ButtonBuilder().setCustomId(`resume:${agentId}`).setLabel(label.slice(0, 80)).setStyle(ButtonStyle.Primary);
type CommandInteraction = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction;

function controls(payload: Publication): ActionRowBuilder<ButtonBuilder>[] {
  if (payload.run.presentation === 'report' && finishedStates.has(payload.run.state)) return [];
  if (!payload.first) return [];
  const rows = payload.permissions.slice(0, 4).map(p => new ActionRowBuilder<ButtonBuilder>().addComponents(
    p.choices.slice(0, 5).map(choice => new ButtonBuilder().setCustomId(`permit:${p.id}:${choice.id}`).setLabel(choice.label.slice(0, 80)).setStyle(choice.id === 'deny' || choice.id === 'reject' ? ButtonStyle.Danger : ButtonStyle.Primary)),
  ));
  const run = payload.run;
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (!finishedStates.has(run.state)) row.addComponents(new ButtonBuilder().setCustomId(`cancel:${run.id}`).setLabel('取消本轮').setStyle(ButtonStyle.Danger));
  else if (!run.holdsSlot) row.addComponents(new ButtonBuilder().setCustomId(`withdraw:${run.id}`).setLabel('撤回回复').setStyle(ButtonStyle.Secondary));
  if (run.state === 'interrupted') row.addComponents(new ButtonBuilder().setCustomId(`recover:${run.id}`).setLabel('核对执行状态').setStyle(ButtonStyle.Primary));
  if (row.components.length) rows.push(row);
  return rows;
}

export class DiscordTransport implements MessageTransport {
  constructor(private client: Client, private routing?: ChannelRouting) {}
  ready(): boolean { return this.client.isReady(); }
  async owns(channelId: string, bindingId?: string): Promise<boolean> {
    if (!this.routing) return true;
    const channel = await this.client.channels.fetch(channelId);
    return this.routing.owns(channel?.isThread() ? channel.parentId! : channelId, bindingId);
  }
  private async channel(id: string): Promise<SendableChannels> {
    const channel = await this.client.channels.fetch(id);
    if (!channel?.isSendable()) throw new Error('频道当前无法发送消息。');
    return channel;
  }
  private async ownsPublication(run: Publication['run'], channelId: string): Promise<boolean> {
    if (run.forum && run.channelId && !await this.owns(run.channelId, run.bindingId)) return false;
    return this.owns(channelId, run.forum?.bindingId ?? run.bindingId);
  }
  async send(channelId: string, payload: Publication): Promise<string> {
    if (!await this.ownsPublication(payload.run, channelId)) throw new OwnershipChangedError();
    const options: MessageCreateOptions = {
      flags: payload.run.presentation === 'report' ? MessageFlags.SuppressEmbeds : undefined,
      content: payload.content, components: controls(payload), allowedMentions: {parse: [], repliedUser: false}, nonce: payload.nonce, enforceNonce: true,
      files: payload.file ? [new AttachmentBuilder(payload.file.data, {name: payload.file.name, title: payload.file.name, description: payload.file.name})] : payload.attachment ? [new AttachmentBuilder(payload.attachment, {name: `task-${payload.run.number}.${payload.run.kind === 'agent' ? 'md' : 'txt'}`})] : [],
    };
    if (payload.run.inputMessageId && !payload.run.forum) options.reply = {messageReference: payload.run.inputMessageId, failIfNotExists: false};
    return (await (await this.channel(channelId)).send(options)).id;
  }
  async edit(channelId: string, messageId: string, payload: Publication): Promise<void> {
    if (!await this.ownsPublication(payload.run, channelId)) throw new OwnershipChangedError();
    const channel = await this.channel(channelId);
    const options: MessageEditOptions = {
      flags: payload.run.presentation === 'report' ? MessageFlags.SuppressEmbeds : undefined,
      content: payload.content, components: controls(payload), allowedMentions: {parse: [], repliedUser: false}, attachments: [],
      files: payload.file ? [new AttachmentBuilder(payload.file.data, {name: payload.file.name, title: payload.file.name, description: payload.file.name})] : payload.attachment ? [new AttachmentBuilder(payload.attachment, {name: `task-${payload.run.number}.${payload.run.kind === 'agent' ? 'md' : 'txt'}`})] : [],
    };
    await channel.messages.edit(messageId, options);
  }
  async delete(channelId: string, messageId: string): Promise<void> {
    if (!await this.owns(channelId, undefined)) throw new OwnershipChangedError();
    try { await (await this.channel(channelId)).messages.delete(messageId); }
    catch (error) { if ((error as {code?: number}).code !== 10008) throw error; }
  }
  async find(channelId: string, prefix: string, nonce: string): Promise<string[]> {
    const messages = await (await this.channel(channelId)).messages.fetch({limit: 100});
    return [...messages.values()].filter(m => m.author.id === this.client.user?.id && (String(m.nonce) === nonce || m.content.startsWith(prefix + '\n'))).map(m => m.id);
  }
  private async forumChannel(run: Publication['run']) {
    if (!run.forum || !await this.ownsPublication(run, run.forum.channelId)) throw new OwnershipChangedError();
    const channel = await this.client.channels.fetch(run.forum.channelId);
    if (channel?.type !== ChannelType.GuildForum) throw new Error('报告目标不是 Discord 论坛频道。');
    return channel;
  }
  async createForum(payload: Publication) {
    const channel = await this.forumChannel(payload.run);
    const thread = await channel.threads.create({name: payload.run.forum!.title, autoArchiveDuration: 10080,
      message: {content: payload.content, allowedMentions: {parse: []}, flags: payload.run.presentation === 'report' ? MessageFlags.SuppressEmbeds : undefined}, reason: 'CodeOrbit scheduled report'});
    const starter = await thread.fetchStarterMessage();
    if (!starter) throw new Error('论坛首帖尚不可读取，请核对投递状态。');
    return {threadId: thread.id, messageId: starter.id, createdAt: thread.createdTimestamp!};
  }
  async findForum(run: Publication['run']) {
    const channel = await this.forumChannel(run);
    const matches = (threads: Iterable<{id: string; name: string; ownerId: string | null; createdTimestamp: number | null}>) =>
      [...threads].filter(t => t.ownerId === this.client.user?.id && t.name === run.forum!.title);
    let found = matches((await channel.threads.fetchActive()).threads.values());
    let before: Date | undefined;
    // Recover a lost create acknowledgement after a restart, including when
    // Discord has already archived the post. Never blindly create on uncertainty.
    do {
      const page = await channel.threads.fetchArchived({type: 'public', limit: 100, before});
      found.push(...matches(page.threads.values()));
      if (!page.hasMore || !page.threads.size) break;
      const oldest = Math.min(...[...page.threads.values()].map(t => t.archiveTimestamp ?? Date.now()));
      if (oldest < run.createdAt - 60000) break;
      before = new Date(oldest);
    } while (true);
    if (found.length > 1) throw new Error('同名论坛报告不止一条，请核对后重试。');
    if (!found.length) return undefined;
    const thread = await channel.threads.fetch(found[0]!.id);
    const starter = await thread?.fetchStarterMessage();
    if (!thread || !starter) throw new Error('无法读取论坛首帖。');
    return {threadId: thread.id, messageId: starter.id, createdAt: thread.createdTimestamp!};
  }
  async archiveForum(channelId: string, bindingId: string) {
    if (!await this.owns(channelId, bindingId)) throw new OwnershipChangedError();
    const thread = await this.client.channels.fetch(channelId, {force: true});
    if (!thread?.isThread()) throw new Error('归档目标不是帖子。');
    if (!thread.archived) await thread.setArchived(true, 'CodeOrbit report retention elapsed');
  }
}

function picker(selection: Selection): {content: string; components: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[]} {
  const models = selection.type === 'models';
  if (!selection.entries.length) return {content: models ? '后端未返回可用模型。' : '当前项目还没有可选择的会话。', components: []};
  const menu = new StringSelectMenuBuilder().setCustomId(`${models ? 'modelpick' : 'choose'}:${selection.id}`).setPlaceholder(models ? '选择该实例后续使用的模型' : selection.type === 'switch' ? '选择默认会话' : '选择要继续的原生会话')
    .addOptions(selection.entries.map((entry, index) => ({label: entry.label.slice(0, 100) || entry.id, value: String(index), description: entry.description?.slice(0, 100)})));
  const rows: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] = [new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(menu)];
  if (selection.nextCursor) rows.push(new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`${models ? 'modelpage' : 'page'}:${selection.id}`).setLabel('下一页').setStyle(ButtonStyle.Secondary)));
  return {content: models ? '选择后只改变该实例的新任务设置，不切换默认对话。可用 /model effort 设置思考强度/变体。' : selection.type === 'switch' ? '选择之后，普通消息会发给该实例。' : '选择后恢复原生会话，并设为频道默认。Codex 会话需要先由原入口释放占用。', components: rows};
}

function reportReply(text: string, name: string): InteractionEditReplyOptions {
  return text.length <= 1850 ? {content: text} : {content: splitText(text, 1750)[0]! + '\n\n完整信息见附件。', files: [new AttachmentBuilder(Buffer.from(text), {name: `${name}.md`})]};
}

export class DiscordBot {
  readonly client = new Client({intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]});
  readonly publisher: Publisher;
  readonly routing: ChannelRouting;
  private get queue() { return this.service.commands; }

  constructor(private service: Service, routing?: ChannelRouting, private receiveAttachments = receiveDiscordAttachments) {
    this.routing = routing ?? new DiscordRouting(service, this.client);
    service.routing = this.routing;
    this.publisher = new Publisher(service, new DiscordTransport(this.client, this.routing));
    this.client.on(Events.Error, error => service.emit('fault', error));
    this.client.on(Events.InteractionCreate, interaction => void this.interaction(interaction).catch(error => service.emit('fault', error)));
    this.client.on(Events.MessageCreate, message => {
      if (message.author.bot || !this.allowed(message.author.id, message.guildId)) return;
      void this.queue.run(message.channelId, async () => {
        if (!await this.routing.owns(message.channelId, undefined, message.id)) return;
        let record: InteractionRecord = this.service.store.get('interactions', `message:${message.id}`)
          ?? {id: `message:${message.id}`, channelId: message.channelId, bindingId: this.service.binding(message.channelId).id, userId: message.author.id, action: 'message', input: message.content, sourceMessageId: message.id, state: 'pending', createdAt: Date.now()};
        if (record.state === 'succeeded' || !await this.routing.owns(message.channelId, record.bindingId, message.id)) return;
        this.service.store.put('interactions', record);
        const referenced = message.reference?.messageId ? await message.fetchReference().catch(() => undefined) : undefined;
        try {
          if (!await this.routing.owns(message.channelId, record.bindingId, message.id)) return;
          const attachments = [...(message.attachments?.values() ?? [])];
          const existing = this.service.store.all('runs').find(r => r.sourceId === `discord:${message.id}`);
          const prepared = !existing ? record.preparedInput ?? this.service.prepareInput({
            sourceId: `discord:${message.id}`, userId: message.author.id, channelId: message.channelId, messageId: message.id, text: message.content,
            replyMessageId: message.reference?.messageId,
            replyToAgent: Boolean(referenced && referenced.author.id === this.client.user?.id && /^\[(codex|opencode|claude)-/.test(referenced.content)),
            quote: referenced?.content,
          }, attachments.length > 0) : undefined;
          if (prepared && (attachments.length || record.inputFiles?.length)) {
            record = {...record, preparedInput: prepared};
            this.service.store.put('interactions', record);
            if (record.inputFiles?.length) verifyReceivedFiles(prepared.cwd, record.inputFiles);
            else {
              record = {...record, inputFiles: await this.receiveAttachments(prepared.cwd, attachments)};
              this.service.store.put('interactions', record);
            }
          }
          if (!await this.routing.owns(message.channelId, record.bindingId, message.id)) return;
          const run = existing ?? this.service.sendPrepared(prepared!, record.inputFiles);
          this.service.store.put('interactions', {...record, state: 'succeeded', runId: run.id, finishedAt: Date.now()});
          await this.publisher.flush();
        } catch (error) {
          const content = errorMessage(error).slice(0, 1900);
          this.service.store.put('interactions', {...record, state: 'failed', response: content, error: errorMessage(error), finishedAt: Date.now()});
          if (!await this.routing.owns(message.channelId, record.bindingId)) return;
          const reply = await message.reply({content, allowedMentions: {parse: [], repliedUser: false}});
          this.service.store.put('interactions', {...this.service.store.get('interactions', record.id)!, messageId: reply?.id});
        }
      }).catch(error => service.emit('fault', error));
    });
  }

  private async respond(interaction: CommandInteraction, payload: string | InteractionEditReplyOptions): Promise<void> {
    const bindingCommand = interaction.isChatInputCommand() && interaction.commandName === 'project' && ['bind', 'unbind'].includes(interaction.options.getSubcommand());
    if (!bindingCommand && !await this.routing.owns(interaction.channelId!, this.service.store.get('interactions', interaction.id)?.bindingId)) return;
    const options: InteractionEditReplyOptions = {components: [], attachments: [], allowedMentions: {parse: [], repliedUser: false}, ...(typeof payload === 'string' ? {content: payload} : payload)};
    const record = this.service.store.get('interactions', interaction.id);
    if (record) this.service.store.put('interactions', {...record, response: options.content ?? ''});
    const message = await interaction.editReply(options);
    const latest = this.service.store.get('interactions', interaction.id);
    if (latest) this.service.store.put('interactions', {...latest, messageId: message?.id});
  }

  private allowed(userId: string, guildId: string | null): boolean {
    return Boolean(guildId && this.service.config.discord.allowedUserIds.includes(userId) && this.service.config.discord.guildIds.includes(guildId));
  }

  async start(): Promise<void> {
    const config = this.service.config.discord;
    if (!config.token || !config.guildIds.length || !config.allowedUserIds.length) throw new Error('Discord 需要 Bot Token、服务器 ID 和获准用户 ID，请按 .env.example 配置。');
    const diagnostic = await inspectDiscord(config);
    if (!diagnostic.applicationMatches) throw new Error('DISCORD_APPLICATION_ID 与 Token 所属应用不匹配。');
    if (diagnostic.missingGuildIds.length) throw new Error(`机器人尚未加入配置的服务器。邀请链接 ${diagnostic.inviteUrl}`);
    if (!diagnostic.messageContentEnabled) throw new Error('请在 Developer Portal → 机器人 → 特权网关意图中开启消息内容意图（Message Content Intent）。');
    const ready = new Promise<void>((resolve, reject) => {
      this.client.once(Events.ClientReady, async () => {
        try {
          for (const guildId of config.guildIds) await this.client.application!.commands.set(commands, guildId);
          this.publisher.start();
          resolve();
        } catch (error) { reject(error); }
      });
    });
    await this.client.login(config.token);
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([ready, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Discord 网关连接超时。')), 30000); })]); }
    finally { clearTimeout(timer); }
  }

  private async interaction(interaction: Interaction): Promise<void> {
    if (!interaction.isRepliable() && !interaction.isAutocomplete()) return;
    if (!this.allowed(interaction.user.id, interaction.guildId)) return;
    const bind = interaction.isChatInputCommand() && interaction.commandName === 'project' && interaction.options.getSubcommand() === 'bind';
    if (bind ? !this.service.isDevice(interaction.options.getString('host', true) ?? '') : !interaction.channelId || !await this.routing.owns(interaction.channelId, undefined, interaction.id)) return;
    if (interaction.isAutocomplete()) {
      const focused = interaction.options.getFocused(true);
      const field = typeof focused === 'object' ? focused.name : 'agent';
      const query = String(typeof focused === 'object' ? focused.value : focused).toLowerCase();
      const read = async (): Promise<{name: string; value: string}[]> => {
        const channel = interaction.channelId!, name = interaction.options.getString?.('agent') ?? undefined;
        if (interaction.commandName === 'model' && field !== 'agent') {
          const info = await this.service.modelInfo(channel, name);
          if (field === 'effort') {
            const selected = interaction.options.getString('name') ?? info.agent.settings?.model ?? info.agent.observedSettings?.model ?? info.catalog.defaults.model;
            return ['default', ...(info.catalog.models.find(m => m.id === selected)?.efforts ?? [])].map(value => ({name: value, value}));
          }
          return info.catalog.models.map(m => ({name: `${m.name} · ${m.id}`.slice(0, 100), value: m.id})).filter(m => m.value.length <= 100);
        }
        if (interaction.commandName === 'agent' && field === 'name') return (await this.service.nativeCommands(channel, name)).commands.map(c => ({name: c.name, value: c.name})).filter(c => c.value.length <= 100);
        return this.service.agents(channel).map(a => ({name: a.name, value: a.name}));
      };
      let timer: NodeJS.Timeout | undefined;
      try {
        const entries = await Promise.race([read().catch(() => []), new Promise<never[]>((resolve) => { timer = setTimeout(() => resolve([]), 1800); })]);
        await interaction.respond(entries.filter(e => (e.name + ' ' + e.value).toLowerCase().includes(query)).slice(0, 25));
      } finally { clearTimeout(timer); }
      return;
    }
    if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isStringSelectMenu()) return;
    const record: InteractionRecord = {id: interaction.id, channelId: interaction.channelId!, userId: interaction.user.id,
      bindingId: bind ? undefined : this.service.binding(interaction.channelId!).id,
      action: interaction.isChatInputCommand() ? interaction.commandName : interaction.customId,
      input: JSON.stringify(interaction.isChatInputCommand() ? {command: interaction.commandName, options: interaction.options.data} : {customId: interaction.customId, values: interaction.isStringSelectMenu() ? interaction.values : undefined}),
      sourceMessageId: interaction.isChatInputCommand() ? undefined : interaction.message?.id, state: 'pending', createdAt: Date.now()};
    const updateSource = !interaction.isChatInputCommand() && /^(choose|resume|page|modelpick|modelpage):/.test(interaction.customId);
    // An acknowledgement claims the interaction before any mutation. Replayed
    // events or duplicate device names must not execute after another claimant.
    try {
      if (updateSource && !interaction.isChatInputCommand()) await interaction.deferUpdate();
      else await interaction.deferReply();
    } catch (error) {
      if ([40060, 10062].includes(Number((error as {code?: number}).code))) return;
      throw error;
    }
    this.service.store.put('interactions', record);
    try {
      if (interaction.isChatInputCommand()) {
        const action = async () => { if (bind || await this.routing.owns(interaction.channelId!, record.bindingId)) await this.command(interaction); };
        if (['cancel', 'status', 'help', 'usage', 'host'].includes(interaction.commandName)) await action();
        else await this.queue.run(interaction.channelId!, action);
      } else if (interaction.isButton() || interaction.isStringSelectMenu()) await this.component(interaction);
      this.service.store.put('interactions', {...this.service.store.get('interactions', record.id)!, state: 'succeeded', finishedAt: Date.now()});
    } catch (error) {
      this.service.store.put('interactions', {...this.service.store.get('interactions', record.id)!, state: 'failed', error: errorMessage(error), finishedAt: Date.now()});
      const text = errorMessage(error).slice(0, 1900);
      const components = error instanceof SessionBusyError && error.agentId ? [new ActionRowBuilder<ButtonBuilder>().addComponents(resumeButton(error.agentId))] : [];
      try {
        if (interaction.deferred || interaction.replied) await this.respond(interaction, {content: text, components});
        else await interaction.reply({content: text, components, allowedMentions: {parse: [], repliedUser: false}});
      } catch (replyError) { this.service.emit('fault', replyError); }
    }
  }

  private async command(interaction: ChatInputCommandInteraction): Promise<void> {
    const channel = interaction.channelId;
    const options = interaction.options;
    switch (interaction.commandName) {
      case 'host': {
        await this.respond(interaction, `**${this.service.deviceName} · 直接连接 Discord**\n设备 ID：\`${this.service.hosts.owner}\`\n项目目录：${this.service.project(this.service.binding(channel).projectId).path}`);
        break;
      }
      case 'project': {
        const sub = options.getSubcommand();
        if (sub === 'bind') {
          const binding = await this.routing.bind(channel, interaction.guildId!, options.getString('path', true), options.getString('host', true), interaction.id);
          const old = this.service.store.all('runs').filter(r => r.channelId === channel && r.projectId !== binding.projectId && !finishedStates.has(r.state));
          const project = this.service.project(binding.projectId);
          await this.respond(interaction, `已绑定到 ${this.service.deviceName} · ${project.path}。${old.length ? `\n原绑定仍有任务 ${old.map(r => '#' + r.number).join('、')}，输出保留在本机。` : ''}`);
        } else if (sub === 'unbind') { await this.routing.unbind(channel); await this.respond(interaction, '已解除频道绑定。普通消息和操作指令将被忽略，直到重新绑定设备。'); }
        else {
          const project = sub === 'concurrency' ? this.service.concurrency(channel, options.getString('mode', true) as 'serial' | 'parallel') : this.service.project(this.service.binding(channel).projectId);
          await this.respond(interaction, `执行主机 ${this.service.deviceName}\n项目目录 ${project.path}\n执行模式 ${project.concurrency}，并行额度 ${project.concurrency === 'serial' ? 1 : project.limit}`);
        }
        break;
      }
      case 'task': {
        const sub = options.getSubcommand();
        let result: unknown;
        if (sub === 'create') result = this.service.tasks.create(channel, interaction.user.id, `discord:${interaction.id}`, {
          name: options.getString('name', true), prompt: options.getString('prompt', true), cron: options.getString('cron') ?? undefined,
          timezone: options.getString('timezone') ?? 'Asia/Shanghai', leadMinutes: options.getInteger('lead') ?? 0});
        else if (sub === 'list') result = this.service.tasks.list(channel);
        else if (sub === 'status') result = this.service.tasks.status(options.getString('id', true), channel);
        else if (sub === 'run') result = this.service.tasks.runNow(options.getString('id', true), channel, interaction.id);
        else result = this.service.tasks.control(options.getString('id', true), channel, sub as 'pause' | 'resume' | 'delete' | 'cancel');
        await this.respond(interaction, reportReply(JSON.stringify(result, null, 2), 'tasks'));
        break;
      }
      case 'agent': {
        if (options.getSubcommand() === 'start') {
          const agent = await this.service.startAgent(channel, options.getString('type', true) as Backend, options.getString('name') ?? undefined, undefined, interaction.id, permissionModeSchema.optional().parse(options.getString('permission') ?? undefined));
          await this.respond(interaction, `已开启 ${agent.name}，权限：${permissionLabel(agent.permissionMode)}。当前默认会话为 ${agent.name}。`);
        } else if (options.getSubcommand() === 'commands') {
          const result = await this.service.nativeCommands(channel, options.getString('agent') ?? undefined);
          await this.respond(interaction, reportReply(`**${result.agent.name} · 可执行原生命令**\n\n${result.commands.map(c => `- \`/${c.name}\`：${c.description}${c.acceptsArguments ? '（可附参数）' : ''}`).join('\n') || '当前没有可执行命令。'}\n\n使用 /agent command 运行。模型与用量分别使用 /model 和 /usage；终端界面专用命令不在此列表。`, 'native-commands'));
        } else if (options.getSubcommand() === 'command') {
          const run = await this.service.nativeCommand({channelId: channel, agentName: options.getString('agent') ?? undefined, name: options.getString('name', true), arguments: options.getString('arguments') ?? undefined, sourceId: `discord:${interaction.id}`, userId: interaction.user.id});
          await this.respond(interaction, `已提交原生命令 /${run.nativeCommand!.name}，任务 #${run.number}。可用任务按钮取消。`);
        } else {
          const binding = this.service.binding(channel);
          const agents = this.service.agents(channel);
          const runs = this.service.store.all('runs');
          const content = agents.map(a => {
            const active = runs.find(r => r.agentId === a.id && r.holdsSlot);
            const queued = runs.filter(r => r.agentId === a.id && r.state === 'queued').length;
            return `${a.name}${a.id === binding.defaultAgentId ? ' · 默认' : ''} · ${active ? `#${active.number} ${stateLabels[active.state]}` : agentStates[a.state]} · ${permissionLabel(a.permissionMode)} · 排队 ${queued}${a.error ? `\n${a.error.slice(0, 450)}` : ''}`;
          }).join('\n\n').slice(0, 1900) || '当前频道还没有实例。用 /agent start 开启新会话，或用 /session list 查询并恢复绑定目录下的原生历史。';
          const blocked = agents.filter(a => a.state === 'blocked' && a.nativeSessionId).slice(0, 5);
          const components = blocked.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(blocked.map(a => resumeButton(a.id, `重试恢复 ${a.name}`)))] : [];
          await this.respond(interaction, {content: `实例状态 · ${new Date().toLocaleString('zh-CN')}\n\n${content}`, components});
        }
        break;
      }
      case 'model': {
        const name = options.getString('agent') ?? undefined;
        const model = options.getString('name') ?? undefined, effort = options.getString('effort') ?? undefined, reset = options.getBoolean('reset') ?? false;
        if (reset && (model || effort)) throw new Error('reset 不能与模型或强度设置同时使用。');
        if (model || effort || reset) await this.service.setModel(channel, name, {model, effort}, reset);
        const info = await this.service.modelInfo(channel, name);
        const menu = picker(await this.service.modelSelection(channel, info.agent.id));
        await this.respond(interaction, {...reportReply(formatModel(info) + '\n\n' + menu.content, 'model'), components: menu.components});
        break;
      }
      case 'usage': await this.respond(interaction, reportReply(formatUsage(await this.service.usage(channel, options.getString('agent') ?? undefined, options.getString('run') ?? undefined)), 'usage')); break;
      case 'switch': await this.respond(interaction, picker(await this.service.selection(channel, 'switch'))); break;
      case 'session': await this.respond(interaction, picker(await this.service.selection(channel, 'history', options.getString('type', true) as Backend))); break;
      case 'cancel': {
        const runs = this.service.cancel({channelId: channel, runId: options.getString('run') ?? undefined, agentName: options.getString('agent') ?? undefined, all: options.getString('scope') === 'all'});
        await this.respond(interaction, runs.map(r => `#${r.number} ${stateLabels[r.state]}`).join('\n') || '该实例当前没有待处理任务。');
        break;
      }
      case 'file': {
        const run = this.service.sendFile({channelId: channel, path: options.getString('path', true), sourceId: `discord:${interaction.id}`, userId: interaction.user.id});
        await this.respond(interaction, `已提交文件发送任务 #${run.number}，附件会发送到本频道。`);
        break;
      }
      case 'sh': {
        const run = await this.service.shell({sourceId: `discord:${interaction.id}`, userId: interaction.user.id, channelId: channel, command: options.getString('command', true)});
        await this.respond(interaction, `已提交 shell 任务 #${run.number}。`);
        break;
      }
      case 'status': {
        const status = this.service.status(channel);
        const runs = this.service.store.all('runs').filter(r => r.channelId === channel).slice(-12);
        const uncertain = this.service.store.all('outbox').filter(o => o.channelId === channel && o.state === 'delivery_uncertain').slice(0, 4);
        const binding = this.service.store.all('bindings').find(b => b.channelId === channel && b.active);
        const agent = binding?.defaultAgentId ? this.service.store.get('agents', binding.defaultAgentId) : undefined;
        const content = [`主机 ${binding ? this.service.deviceName : '尚未绑定'}`, `目录 ${binding ? this.service.project(binding.projectId).path : '尚未绑定'}`, `默认会话 ${agent?.name ?? '尚未选择'}`, ...runs.map(r => `#${r.number} ${stateLabels[r.state]} ${r.agentId ? this.service.store.get('agents', r.agentId)?.name : 'shell'}`)].join('\n');
        const components = uncertain.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(uncertain.map(o => new ButtonBuilder().setCustomId(`retry:${o.runId}`).setLabel(`重发 #${this.service.getRun(o.runId).number}`).setStyle(ButtonStyle.Secondary)))] : [];
        await this.respond(interaction, {content: content.slice(0, 1900), components, files: [new AttachmentBuilder(Buffer.from(JSON.stringify(status, null, 2)), {name: 'status.json'})]});
        break;
      }
      default: await this.respond(interaction, helpText);
    }
  }

  private async component(interaction: ButtonInteraction | StringSelectMenuInteraction): Promise<void> {
    const [action, target, choice] = interaction.customId.split(':');
    const channelId = interaction.channelId;
    if (!target) throw new Error('控件参数无效。');
    if (action === 'choose' && interaction.isStringSelectMenu()) {
      const agent = await this.queue.run(channelId, () => this.service.choose(channelId, target, Number(interaction.values[0]), interaction.id));
      await this.respond(interaction, `当前默认会话为 ${agent.name}。`);
    } else if (action === 'modelpick' && interaction.isStringSelectMenu()) {
      const agent = await this.queue.run(channelId, () => this.service.chooseModel(channelId, target, Number(interaction.values[0])));
      await this.respond(interaction, reportReply('已保存模型设置。\n' + formatModel(await this.service.modelInfo(channelId, agent.id)), 'model'));
    } else if (action === 'modelpage') {
      const selection = this.service.store.get('selections', target);
      if (!selection || selection.type !== 'models' || selection.channelId !== channelId || selection.bindingId !== this.service.binding(channelId).id || !selection.agentId) throw new Error('模型选择器已过期。');
      const info = await this.service.modelInfo(channelId, selection.agentId);
      const menu = picker(await this.service.modelSelection(channelId, selection.agentId, selection.nextCursor));
      await this.respond(interaction, {...reportReply(formatModel(info) + '\n\n' + menu.content, 'model'), components: menu.components});
    } else if (action === 'page') {
      const selection = this.service.store.get('selections', target);
      if (!selection || selection.type === 'models' || selection.channelId !== channelId || selection.bindingId !== this.service.binding(channelId).id) throw new Error('选择器已过期，请重新打开。');
      await this.respond(interaction, picker(await this.service.selection(channelId, selection.type, selection.backend, selection.nextCursor)));
    } else if (action === 'resume') {
      const source = this.service.agents(channelId).find(a => a.id === target);
      if (!source?.nativeSessionId) throw new Error('实例已不属于当前项目，请重新打开历史列表。');
      const agent = await this.queue.run(channelId, () => this.service.startAgent(channelId, source.backend, undefined, source.nativeSessionId, interaction.id));
      await this.respond(interaction, `已恢复 ${agent.name}，并设为默认会话。继续沿用原生会话 ${agent.nativeSessionId}。`);
    } else if (action === 'cancel') {
      const runs = this.service.cancel({channelId, runId: target});
      await this.respond(interaction, runs.map(r => `#${r.number} ${stateLabels[r.state]}`).join('\n'));
    } else if (action === 'permit') {
      this.service.answer(target, choice ?? '', channelId);
      await this.respond(interaction, '已提交你的选择。');
    } else if (action === 'withdraw') {
      this.service.withdraw(target, channelId);
      await this.respond(interaction, '正在撤回任务回复。');
    } else if (action === 'recover') {
      this.service.getRun(target, channelId);
      await this.service.recover(target);
      await this.respond(interaction, '已核对任务状态。可以通过历史列表继续对应会话。');
    } else if (action === 'retry') {
      this.service.retryDelivery(target, channelId);
      await this.respond(interaction, '已安排重新发送保存的结果。');
    } else throw new Error('控件已失效。');
  }

  stopReceiving(): void { this.client.removeAllListeners(Events.MessageCreate); this.client.removeAllListeners(Events.InteractionCreate); }
  async close(): Promise<void> { this.stopReceiving(); await this.publisher.close(); this.client.destroy(); }
}
