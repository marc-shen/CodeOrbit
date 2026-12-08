import test from 'node:test';
import assert from 'node:assert/strict';
import { Events } from 'discord.js';
import { DiscordBot } from '../src/bot/discord.js';
import { commands } from '../src/bot/commands.js';
import { fixture, until } from './helpers.js';
import type { ChannelRouting } from '../src/bot/routing.js';
import { sleep } from '../src/core/util.js';
import { SessionBusyError } from '../src/core/errors.js';

function testBot(f: ReturnType<typeof fixture>) {
  const routing: ChannelRouting = {
    owns: async channel => f.store.all('bindings').some(b => b.channelId === channel && b.active),
    bind: async (channel, guild, path, host) => { assert(f.service.isDevice(host)); return f.service.bind(channel, guild, path); },
    unbind: async channel => f.service.unbind(channel),
  };
  return new DiscordBot(f.service, routing);
}

test('Discord message entry authorizes users and routes ordinary/prefixed/reply messages', async t => {
  const f = fixture(); t.after(() => f.close()); const bot = testBot(f); t.after(() => bot.close());
  await f.service.bind('channel', 'guild', f.path); const a = await f.service.startAgent('channel', 'codex', '实现'); const b = await f.service.startAgent('channel', 'codex', '测试');
  const errors: string[] = [];
  const send = (id: string, content: string, owner = 'owner', replyId?: string) => bot.client.emit(Events.MessageCreate, {
    id, content, author: {id: owner, bot: false}, guildId: 'guild', channelId: 'channel', reference: replyId ? {messageId: replyId} : undefined,
    fetchReference: async () => ({author: {id: 'bot'}, content: '旧回复'}), reply: async (value: any) => errors.push(value.content),
  } as any);
  send('denied', 'hello', 'stranger'); send('1', 'hello'); await until(() => f.store.all('runs').length === 1);
  assert.equal(f.store.all('runs')[0]!.agentId, b.id);
  send('2', 'codex-实现> work'); await until(() => f.store.all('runs').length === 2);
  const run = f.store.all('runs')[1]!; assert.equal(run.agentId, a.id);
  f.store.put('messages', {id: 'old', channelId: 'channel', agentId: a.id, runId: run.id, text: '旧回复'});
  send('3', 'continue', 'owner', 'old'); await until(() => f.store.all('runs').length === 3);
  assert.equal(f.store.all('runs')[2]!.agentId, a.id); assert.equal(f.service.binding('channel').defaultAgentId, b.id); assert.deepEqual(errors, []);
});

test('Discord busy restore shows a retry button that keeps the original instance and session', async t => {
  const f = fixture(); t.after(() => f.close()); const bot = testBot(f); t.after(() => bot.close());
  await f.service.bind('channel', 'guild', f.path); const sessionId = await f.adapter.create(f.path);
  const resume = f.adapter.resume.bind(f.adapter); let busy = true;
  f.adapter.resume = async (cwd, id) => { if (busy) throw new SessionBusyError('codex', id); await resume(cwd, id); };
  const selection = await f.service.selection('channel', 'history', 'codex');
  let response: any;
  let updates = 0;
  const base: any = {channelId: 'channel', guildId: 'guild', user: {id: 'owner'}, message: {id: 'same-card'}, deferred: true, isRepliable: () => true, isAutocomplete: () => false, isChatInputCommand: () => false,
    deferReply: async () => { throw new Error('A component must edit its source card'); }, deferUpdate: async () => { updates++; }, editReply: async (r: any) => { response = r; return {id: 'same-card'}; }};
  bot.client.emit(Events.InteractionCreate, {...base, id: 'choose-busy', customId: 'choose:' + selection.id, values: ['0'], isButton: () => false, isStringSelectMenu: () => true});
  await until(() => response); assert.match(response.content, /占用/);
  const retryId = response.components[0].components[0].data.custom_id; assert(retryId.startsWith('resume:'));
  const blocked = f.service.agents('channel')[0]!;
  busy = false; response = undefined;
  bot.client.emit(Events.InteractionCreate, {...base, id: 'retry-ready', customId: retryId, isButton: () => true, isStringSelectMenu: () => false});
  await until(() => response); assert.match(response.content, /已恢复/); assert.deepEqual(response.components, []); assert.equal(updates, 2);
  assert.equal(f.service.agents('channel').length, 1); assert.equal(f.service.binding('channel').defaultAgentId, blocked.id);
  assert.equal(f.service.agents('channel')[0]!.nativeSessionId, sessionId);
  assert.equal(f.store.get('interactions', 'choose-busy')!.state, 'failed');
  await until(() => f.store.get('interactions', 'retry-ready')?.state === 'succeeded');
  assert.equal(f.store.get('interactions', 'retry-ready')!.messageId, 'same-card');
  assert.match(f.store.get('interactions', 'retry-ready')!.response!, /已恢复/);
});

test('Discord slash switch opens a selector without arguments; unbound autocomplete stays silent', async t => {
  const f = fixture(); t.after(() => f.close()); const bot = testBot(f); t.after(() => bot.close());
  assert.deepEqual(commands.find(c => c.name === 'switch')!.options, []);
  await f.service.bind('channel', 'guild', f.path); await f.service.startAgent('channel', 'codex', '实现');
  let response: any;
  const interaction: any = {id: 'switch-request', commandName: 'switch', options: {data: []}, channelId: 'channel', guildId: 'guild', user: {id: 'owner'}, isRepliable: () => true, isAutocomplete: () => false, isChatInputCommand: () => true,
    deferReply: async (options: any) => { assert.equal(options?.flags, undefined, 'Command replies must be persistent channel messages'); }, editReply: async (r: any) => { response = r; return {id: 'public-menu'}; }};
  bot.client.emit(Events.InteractionCreate, interaction); await until(() => response);
  assert.match(response.content, /普通消息/); assert(response.components[0].components[0].data.custom_id.startsWith('choose:'));
  await until(() => f.store.get('interactions', interaction.id)?.state === 'succeeded');
  assert.equal(f.store.get('interactions', interaction.id)!.messageId, 'public-menu');
  let suggestions: unknown;
  bot.client.emit(Events.InteractionCreate, {guildId: 'guild', user: {id: 'owner'}, channelId: 'unbound', isRepliable: () => false, isAutocomplete: () => true, isChatInputCommand: () => false, options: {getFocused: () => ''}, respond: async (r: unknown) => { suggestions = r; }} as any);
  await sleep(30); assert.equal(suggestions, undefined);
});

test('unbound chat and unauthorized commands stay silent without local records', async t => {
  const f = fixture(); t.after(() => f.close()); const bot = testBot(f); t.after(() => bot.close());
  let responses = 0;
  bot.client.emit(Events.MessageCreate, {id: 'unbound-text', content: '未绑定时的消息', channelId: 'channel', guildId: 'guild', author: {id: 'owner', bot: false}, reply: async () => { responses++; }} as any);
  bot.client.emit(Events.InteractionCreate, {id: 'denied', guildId: 'guild', user: {id: 'stranger'}, isRepliable: () => true, isAutocomplete: () => false, reply: async () => { responses++; }} as any);
  await sleep(30); assert.equal(responses, 0); assert.equal(f.store.all('runs').length, 0); assert.equal(f.store.all('interactions').length, 0);
});

test('Discord model picker targets its captured instance; usage and native command handlers are public and durable', async t => {
  const f = fixture(); t.after(() => f.close()); const bot = testBot(f); t.after(() => bot.close());
  await f.service.bind('channel', 'guild', f.path); const a = await f.service.startAgent('channel', 'codex', '实现'); const b = await f.service.startAgent('channel', 'codex', '测试');
  const responses = new Map<string, any>();
  const slash = (id: string, commandName: string, values: Record<string, string> = {}, sub = '') => {
    const item: any = {id, commandName, channelId: 'channel', guildId: 'guild', user: {id: 'owner'}, deferred: true, isRepliable: () => true, isAutocomplete: () => false, isChatInputCommand: () => true,
      options: {data: [], getString: (key: string) => values[key] ?? null, getBoolean: () => false, getSubcommand: () => sub},
      deferReply: async (options: any) => assert.equal(options?.flags, undefined), editReply: async (response: any) => { responses.set(id, response); return {id: 'card-' + id}; }};
    bot.client.emit(Events.InteractionCreate, item);
  };
  slash('models', 'model', {agent: a.name}); await until(() => responses.has('models'));
  const customId = responses.get('models').components[0].components[0].data.custom_id; assert.match(customId, /^modelpick:/);
  bot.client.emit(Events.InteractionCreate, {id: 'pick-model', channelId: 'channel', guildId: 'guild', user: {id: 'owner'}, message: {id: 'card-models'}, customId, values: ['1'], deferred: true,
    isRepliable: () => true, isAutocomplete: () => false, isChatInputCommand: () => false, isButton: () => false, isStringSelectMenu: () => true,
    deferUpdate: async () => {}, editReply: async (response: any) => { responses.set('pick-model', response); return {id: 'card-models'}; }} as any);
  await until(() => responses.has('pick-model')); assert.equal(f.service.targetAgent('channel', a.name).settings?.model, 'model-b'); assert.equal(f.service.binding('channel').defaultAgentId, b.id);
  slash('usage', 'usage', {agent: a.name}); await until(() => responses.has('usage')); assert.match(responses.get('usage').content, /账号配额/);
  slash('command', 'agent', {agent: a.name, name: 'compact'}, 'command'); await until(() => responses.has('command'));
  const run = f.store.all('runs')[0]!; assert.equal(run.agentId, a.id); assert.equal(run.nativeCommand?.name, 'compact'); assert.equal(run.settings?.model, 'model-b');
  await until(() => f.store.get('interactions', 'command')?.state === 'succeeded');
  assert(commands.some(c => c.name === 'model')); assert(commands.some(c => c.name === 'usage'));
});

test('Discord binding requires an explicit device and ignores commands naming another device', async t => {
  const f = fixture(); t.after(() => f.close()); const bot = testBot(f); t.after(() => bot.close());
  f.config.deviceName = 'studio';
  const bind: any = commands.find(c => c.name === 'project')!.options!.find(c => c.name === 'bind');
  assert.equal(bind.options.find((o: any) => o.name === 'host').required, true);
  assert.equal(bind.options.find((o: any) => o.name === 'host').autocomplete, undefined);
  let response: any; let acknowledgements = 0;
  const interaction = (host: string): any => ({id: 'bind-' + host, commandName: 'project', guildId: 'guild', channelId: 'unbound', user: {id: 'owner'}, isRepliable: () => true, isAutocomplete: () => false, isChatInputCommand: () => true,
    options: {data: [], getSubcommand: () => 'bind', getString: (name: string) => name === 'host' ? host : f.path},
    deferReply: async () => { acknowledgements++; }, editReply: async (r: any) => { response = r; return {id: 'card'}; }});
  bot.client.emit(Events.InteractionCreate, interaction('mac')); await sleep(30); assert.equal(acknowledgements, 0);
  bot.client.emit(Events.InteractionCreate, interaction('studio')); await until(() => response); assert.match(response.content, /studio/);
  assert.equal(f.service.project(f.service.binding('unbound').projectId).hostId, 'local');
  const replay = interaction('studio'); replay.deferReply = async () => { throw Object.assign(new Error('acknowledged'), {code: 40060}); };
  const count = f.store.all('bindings').length; response = undefined;
  bot.client.emit(Events.InteractionCreate, replay); await sleep(30); assert.equal(response, undefined); assert.equal(f.store.all('bindings').length, count);
});

test('Discord exposes permission choices including Codex unattended and persists the selected mode', async t => {
  const start: any = commands.find(c => c.name === 'agent')?.options?.find(c => c.name === 'start');
  assert.deepEqual(start.options.find((o: any) => o.name === 'permission').choices.map((c: any) => c.value), ['yolo', 'approval', 'read-only', 'unattended']);
  const f = fixture(); t.after(() => f.close()); const bot = testBot(f); t.after(() => bot.close());
  await f.service.bind('channel', 'guild', f.path); let response: any;
  bot.client.emit(Events.InteractionCreate, {id: 'permissions', commandName: 'agent', guildId: 'guild', channelId: 'channel', user: {id: 'owner'}, isRepliable: () => true, isAutocomplete: () => false, isChatInputCommand: () => true,
    options: {data: [], getSubcommand: () => 'start', getString: (name: string) => ({type: 'codex', name: 'full', permission: 'yolo'})[name as 'type'] ?? null},
    deferReply: async () => {}, editReply: async (r: any) => { response = r; return {id: 'created'}; },
  } as any);
  await until(() => response); assert.match(response.content, /YOLO（全部权限）/); assert.equal(f.service.targetAgent('channel').permissionMode, 'yolo');
});

test('Discord file command uses the bound project and returns a public durable job', async t => {
  assert(commands.some(c => c.name === 'file'));
  const f = fixture(); t.after(() => f.close()); const bot = testBot(f); t.after(() => bot.close());
  await f.service.bind('channel', 'guild', f.path); let response: any;
  bot.client.emit(Events.InteractionCreate, {id: 'file-send', commandName: 'file', guildId: 'guild', channelId: 'channel', user: {id: 'owner'}, isRepliable: () => true, isAutocomplete: () => false, isChatInputCommand: () => true,
    options: {data: [], getString: () => 'reports/中文 文件.pdf'}, deferReply: async (options: any) => { assert.equal(options?.flags, undefined); },
    editReply: async (r: any) => { response = r; return {id: 'file-card'}; },
  } as any);
  await until(() => response); assert.match(response.content, /文件发送任务/);
  const run = f.store.all('runs')[0]!; assert.equal(run.kind, 'file'); assert.equal(run.cwd, f.path); assert.equal(run.input, 'reports/中文 文件.pdf');
  assert.equal(f.store.get('interactions', 'file-send')?.state, 'succeeded');
});

test('Discord attachment transport preserves Unicode names in titles during send and edit', async t => {
  const {DiscordTransport} = await import('../src/bot/discord.js');
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const run = f.service.sendFile({channelId: 'c', userId: 'u', sourceId: 'transport', path: '报告 文件.md'});
  const sent: any[] = [], edited: any[] = [];
  const transport = new DiscordTransport({channels: {fetch: async () => ({isSendable: () => true, send: async (options: any) => { sent.push(options); return {id: 'file'}; }, messages: {edit: async (_id: string, options: any) => edited.push(options)}})}} as any);
  const payload = {content: 'file', run, permissions: [], first: false, nonce: 'file', file: {name: '报告 文件.md', data: Buffer.from('CONTENT')}};
  await transport.send('c', payload); await transport.edit('c', 'file', payload);
  for (const options of [sent[0], edited[0]]) { assert.equal(options.files[0].title, '报告 文件.md'); assert.equal(options.files[0].description, '报告 文件.md'); assert.equal(options.files[0].attachment.toString(), 'CONTENT'); assert.deepEqual(options.allowedMentions.parse, []); }
  assert.deepEqual(edited[0].attachments, []);
});
