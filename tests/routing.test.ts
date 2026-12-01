import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Events } from 'discord.js';
import { DiscordBot } from '../src/bot/discord.js';
import { DiscordRouting, readRoute, routeTopic } from '../src/bot/routing.js';
import { dispatch } from '../src/api.js';
import { fixture, until } from './helpers.js';
import { sleep } from '../src/core/util.js';

function sharedChannel() {
  const topics = new Map<string, string | null>(); let fail = false;
  return {topics, set fail(value: boolean) { fail = value; }, client: {
    isReady: () => true,
    channels: {fetch: async (id: string, options: any) => {
      assert.equal(options.force, true);
      return {id, type: ChannelType.GuildText, guildId: 'guild', topic: topics.get(id) ?? null,
        setTopic: async (topic: string) => { if (fail) throw new Error('forbidden'); topics.set(id, topic); }};
    }},
  } as any};
}
const slash = (id: string, command: string, values: Record<string, string>, replies: string[], sub = '', claim?: () => void): any => ({
  id, commandName: command, channelId: 'channel', guildId: 'guild', user: {id: 'owner'}, deferred: true,
  isRepliable: () => true, isAutocomplete: () => false, isChatInputCommand: () => true,
  options: {data: [], getString: (name: string) => values[name] ?? null, getSubcommand: () => sub},
  deferReply: async () => { claim?.(); }, editReply: async (payload: any) => { replies.push(payload.content); return {id: `reply-${id}`}; },
});

test('Discord route marker preserves the human topic, rejects ambiguous ownership and enforces topic size', () => {
  const route = {host: 'studio', device: '11111111-1111-1111-1111-111111111111', binding: '22222222-2222-2222-2222-222222222222'};
  const topic = routeTopic('项目说明', route); assert.deepEqual(readRoute(topic), route);
  assert.equal(routeTopic(topic), '项目说明'); assert.equal(readRoute(topic + '\n' + topic), undefined);
  assert.equal(readRoute('[codeorbit:v9 host=mac]'), undefined);
  assert.throws(() => routeTopic('x'.repeat(1024), route), /空间不足/);
});

test('two independent gateways receive the same events but only the explicitly bound device runs and replies', async t => {
  const mac = fixture(), studio = fixture(); t.after(() => mac.close()); t.after(() => studio.close());
  mac.config.deviceName = 'mac'; studio.config.deviceName = 'studio';
  const shared = sharedChannel(); shared.topics.set('channel', 'Keep this topic');
  const mr = new DiscordRouting(mac.service, shared.client), sr = new DiscordRouting(studio.service, shared.client);
  const mb = new DiscordBot(mac.service, mr), sb = new DiscordBot(studio.service, sr); t.after(() => mb.close()); t.after(() => sb.close());
  mb.publisher.flush = sb.publisher.flush = async () => {};
  const replies: string[] = [];
  const emit = async (event: any) => { mb.client.emit(Events.InteractionCreate, event); sb.client.emit(Events.InteractionCreate, event); await sleep(40); };
  await emit(slash('unbound', 'sh', {command: 'echo BAD'}, replies)); assert.equal(replies.length, 0);
  await emit(slash('bind-mac', 'project', {host: 'mac', path: mac.path}, replies, 'bind'));
  assert.equal(replies.length, 1); assert.match(replies[0]!, /mac/);
  await emit(slash('mac-work', 'sh', {command: 'echo MAC'}, replies)); assert.equal(mac.store.all('runs').length, 1); assert.equal(studio.store.all('runs').length, 0);
  // Mac misses every event during the rebind. Its persisted binding must not grant access.
  sb.client.emit(Events.InteractionCreate, slash('bind-studio', 'project', {host: 'studio', path: studio.path}, replies, 'bind'));
  await until(() => replies.length === 3); assert.equal(await mr.owns('channel'), false); assert.equal(await sr.owns('channel'), true);
  await emit(slash('studio-work', 'sh', {command: 'echo STUDIO'}, replies)); assert.equal(mac.store.all('runs').length, 1); assert.equal(studio.store.all('runs').length, 1);
  assert.equal(mac.store.get('interactions', 'studio-work'), undefined);
  const agent = await studio.service.startAgent('channel', 'codex', 'test');
  const message: any = {id: 'plain', content: 'hello', channelId: 'channel', guildId: 'guild', author: {id: 'owner', bot: false}, reply: async () => { throw new Error('unexpected error reply'); }};
  mb.client.emit(Events.MessageCreate, message); sb.client.emit(Events.MessageCreate, message);
  await until(() => studio.store.all('runs').length === 2); assert.equal(studio.store.all('runs')[1]!.agentId, agent.id); assert.equal(mac.store.all('runs').length, 1);
  await sr.unbind('channel'); assert.equal(await mr.owns('channel'), false); assert.equal(await sr.owns('channel'), false); assert.equal(shared.topics.get('channel'), 'Keep this topic');
  await emit(slash('after-unbind', 'sh', {command: 'echo BAD'}, replies)); assert.equal(studio.store.all('runs').length, 2);
});

test('topic write failure preserves the old binding; a restart recovers a committed but inactive binding', async t => {
  const f = fixture(); t.after(() => f.close()); f.config.deviceName = 'mac';
  const shared = sharedChannel(), routing = new DiscordRouting(f.service, shared.client);
  const first = await routing.bind('channel', 'guild', f.path, 'mac'); shared.fail = true;
  await assert.rejects(routing.bind('channel', 'guild', f.other, 'mac'), /管理频道/);
  assert.equal(f.service.binding('channel').id, first.id); assert.equal(await routing.owns('channel'), true);
  shared.fail = false; const next = await routing.bind('channel', 'guild', f.other, 'mac');
  f.store.put('bindings', {...next, active: false});
  assert.equal(await new DiscordRouting(f.service, shared.client).owns('channel'), true); assert.equal(f.service.binding('channel').id, next.id);
  assert.equal(await routing.owns('channel', first.id), false);
  assert.equal(await routing.owns('channel', next.id, next.discordAfter), false, 'Replayed pre-binding events cannot become new tasks');
  assert.equal(await routing.owns('channel', next.id, String(BigInt(next.discordAfter!) + 1n)), true);
  await assert.rejects(routing.bind('channel', 'guild', '/definitely-not-a-project-codeorbit', 'mac')); assert.equal(f.service.binding('channel').id, next.id);
});

test('duplicate device names cannot both claim one Discord interaction', async t => {
  const a = fixture(), b = fixture(); t.after(() => a.close()); t.after(() => b.close());
  a.config.deviceName = b.config.deviceName = 'duplicate'; const shared = sharedChannel();
  const ab = new DiscordBot(a.service, new DiscordRouting(a.service, shared.client)), bb = new DiscordBot(b.service, new DiscordRouting(b.service, shared.client)); t.after(() => ab.close()); t.after(() => bb.close());
  let claimed = false; const responses: string[] = [];
  const claim = () => { if (claimed) throw Object.assign(new Error('already acknowledged'), {code: 40060}); claimed = true; };
  ab.client.emit(Events.InteractionCreate, slash('one', 'project', {host: 'duplicate', path: a.path}, responses, 'bind', claim));
  bb.client.emit(Events.InteractionCreate, slash('one', 'project', {host: 'duplicate', path: b.path}, responses, 'bind', claim));
  await until(() => responses.length); await sleep(30); assert.equal(responses.length, 1);
  assert.equal(a.store.all('bindings').filter(b => b.active).length + b.store.all('bindings').filter(b => b.active).length, 1);
});

test('CLI requires a device and shares Discord ownership; stale queued work cannot start on the old device', async t => {
  const f = fixture(); t.after(() => f.close()); f.config.deviceName = 'mac'; f.config.discord.enabled = true;
  const shared = sharedChannel(), router = new DiscordRouting(f.service, shared.client); f.service.routing = router;
  await assert.rejects(dispatch(f.service, {id: 'missing-host', action: 'bind', params: {channel: 'channel', guild: 'guild', path: f.path}}));
  await dispatch(f.service, {id: 'bind', action: 'bind', params: {channel: 'channel', guild: 'guild', path: f.path, host: 'mac'}});
  const run = await f.service.shell({channelId: 'channel', sourceId: 'queued', userId: 'owner', command: 'echo TEST'});
  shared.topics.set('channel', null);
  await assert.rejects(dispatch(f.service, {id: 'wrong', action: 'sh', params: {channel: 'channel', command: 'echo BAD'}}), /未绑定到当前设备/);
  await f.service.start(); await sleep(60); assert.equal(f.executor.jobs.size, 0); assert.equal(f.store.get('runs', run.id)!.state, 'queued');
  await assert.rejects(f.service.ensureProject(f.path, 'studio'), /只在本机/);
});

test('worker migration preserves native sessions, defaults, old reply links, local snapshots and counters', async t => {
  const {exportHost, importHost} = await import('../src/store/migrate-gateway.js');
  const {storageIdentity} = await import('../src/config/index.js');
  const gateway = fixture(), worker = fixture(); t.after(() => gateway.close()); t.after(() => worker.close());
  worker.config.deviceName = 'studio';
  const localProject = await worker.service.ensureProject(worker.path);
  const remoteProject = {...localProject, id: 'remote-project', hostId: 'studio'}; gateway.store.put('projects', remoteProject);
  gateway.store.put('hosts', {id: 'studio', workerId: worker.service.hosts.owner, ssh: 'unused', directory: '/unused', dataDir: '/unused', node: 'unused', storage: {codex: 'native', claude: 'native', opencode: 'native'}});
  const binding = {id: 'binding', channelId: 'channel', guildId: 'guild', projectId: remoteProject.id, active: true, defaultAgentId: 'agent', createdAt: 1}; gateway.store.put('bindings', binding);
  const agent: any = {id: 'agent', channelId: 'channel', projectId: remoteProject.id, backend: 'codex', name: 'codex-5', state: 'ready', nativeSessionId: 'native-session', storageIdentity: 'remote-identity', permissionMode: 'approval', settings: {model: 'model-a'}, createdAt: 1};
  gateway.store.put('agents', agent); worker.store.put('agents', {...agent, projectId: localProject.id, channelId: 'node:old', storageIdentity: storageIdentity('codex', worker.config)});
  const run: any = {id: 'run', number: 12, kind: 'agent', sourceId: 'discord:123', userId: 'owner', channelId: 'channel', bindingId: 'binding', agentId: 'agent', projectId: remoteProject.id, cwd: worker.path, hostId: 'studio', state: 'succeeded', holdsSlot: false, input: 'work', output: 'done', generation: 'g', runtimeId: 'remote-runtime', createdAt: 1};
  gateway.store.put('runs', run); worker.store.put('runs', {...run, sourceId: 'node:old:run', hostId: 'local', projectId: localProject.id, runtimeId: 'local-runtime'});
  gateway.store.put('messages', {id: 'message', channelId: 'channel', runId: 'run', agentId: 'agent', bindingId: 'binding', text: 'done'});
  gateway.store.put('outbox', {id: 'run', runId: 'run', channelId: 'channel', state: 'sent', revision: 3, sentRevision: 3, messageIds: ['message'], updatedAt: 1});
  const data = exportHost(gateway.store, 'studio'); importHost(worker.store, worker.config, data);
  assert.equal(worker.service.binding('channel').defaultAgentId, 'agent'); assert.equal(worker.service.binding('channel').projectId, localProject.id);
  assert.equal(worker.service.targetAgent('channel').nativeSessionId, 'native-session'); assert.equal(worker.service.targetAgent('channel').permissionMode, 'approval');
  assert.equal(worker.store.get('runs', 'run')!.runtimeId, 'local-runtime'); assert.equal(worker.store.get('outbox', 'run')!.state, 'sent');
  const next = worker.service.send({channelId: 'channel', text: 'continue', sourceId: 'new', userId: 'owner', replyMessageId: 'message'});
  assert.equal(next.agentId, 'agent'); assert.equal(next.number, 13); assert.equal(next.hostId, 'local');
  assert.equal(worker.store.next('agent:channel:codex'), 6);
  assert.throws(() => importHost(gateway.store, gateway.config, data), /原 worker/);
});
