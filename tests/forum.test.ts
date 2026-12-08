import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers.js';
import {Publisher, type Publication, type MessageTransport} from '../src/bot/publisher.js';
import {formatRun} from '../src/bot/format.js';

class ForumTransport implements MessageTransport {
  messages = new Map<string, Publication>(); channels: string[] = []; posts = 0; archives = 0;
  post?: {threadId: string; messageId: string; createdAt: number}; loseAck = false; ownsForum = true; failArchive = false;
  ready() { return true; }
  async owns(channel: string) { return channel === 'source' || this.ownsForum; }
  async createForum(p: Publication) { this.posts++; this.post = {threadId: 'thread', messageId: 'starter', createdAt: Date.now()}; this.messages.set('starter', p); if (this.loseAck) { this.loseAck = false; throw new Error('lost create acknowledgement'); } return this.post; }
  async findForum() { return this.post; }
  async archiveForum() { if (this.failArchive) throw new Error('offline'); this.archives++; }
  async send(channel: string, p: Publication) { this.channels.push(channel); const id = String(this.messages.size + 1); this.messages.set(id, p); return id; }
  async edit(channel: string, id: string, p: Publication) { this.channels.push(channel); this.messages.set(id, p); }
  async delete(_: string, id: string) { this.messages.delete(id); }
  async find(_: string, __: string, nonce: string) { return [...this.messages].filter(([, p]) => p.nonce === nonce).map(([id]) => id); }
}
async function setup() {
  const f = fixture(); await f.service.bind('source', 'guild', f.path); await f.service.bind('forum', 'guild', f.path);
  await f.service.startAgent('source', 'codex', 'research', undefined, undefined, 'unattended');
  const task = f.service.tasks.create('source', 'owner', 'daily', {name: '导读', prompt: 'report', presentation: 'report', cron: '30 10 * * *', leadMinutes: 75, retries: 1,
    forum: {channelId: 'forum', titleTemplate: '{date} · arXiv', archiveAfterDays: 7}});
  const occurrence = f.service.tasks.runNow(task.id, 'source', 'first');
  const run = f.service.getRun(occurrence.attempts[0]!);
  f.service.saveRun({...run, deliveryMode: 'final', state: 'succeeded', holdsSlot: false, output: '# 今日导读\n\n总览\n\n### 1. Paper\n\n' + '摘要。'.repeat(6000)});
  return {...f, task, run: f.service.getRun(run.id)};
}

test('forum delivery retains the entire report, uses one dated thread, and omits success metadata', async t => {
  const f = await setup(); t.after(() => f.close()); const transport = new ForumTransport(); const p = new Publisher(f.service, transport);
  f.service.saveRun({...f.run, publishAt: Date.now() + 60000}); await p.flush(); assert.equal(transport.posts, 0);
  f.service.saveRun({...f.service.getRun(f.run.id), publishAt: Date.now() - 1}); await p.flush();
  assert.equal(transport.posts, 1); assert(transport.channels.every(c => c === 'thread'));
  const text = [...transport.messages.values()].map(m => m.content).join('\n');
  assert.equal((text.match(/摘/g) ?? []).length, 6000); assert(!/已完成|耗时|目录：|权限：|模型：/.test(text));
  assert([...transport.messages.values()].every(m => m.content.length <= 2000));
  const box = f.store.get('outbox', f.run.id)!;
  assert.equal(f.service.tasks.status(f.task.id, 'source').occurrences[0]!.runs[0]!.forumThreadId, 'thread');
  assert.equal(box.completionMessageId, undefined); assert.equal(box.archiveAt, transport.post!.createdAt + 7 * 86400000);
  f.service.saveRun({...f.service.getRun(f.run.id)}); await new Publisher(f.service, transport).flush();
  assert.equal(transport.posts, 1); assert.equal(f.store.get('outbox', f.run.id)!.threadId, 'thread');
});

test('lost forum create acknowledgement recovers after restart without a second post', async t => {
  const f = await setup(); t.after(() => f.close()); const transport = new ForumTransport(); transport.loseAck = true;
  await new Publisher(f.service, transport).flush();
  assert.equal(f.store.get('outbox', f.run.id)!.attemptedForum, true);
  assert.equal(f.store.get('outbox', f.run.id)!.state, 'delivery_uncertain');
  f.store.put('outbox', {...f.store.get('outbox', f.run.id)!, updatedAt: 0});
  await new Publisher(f.service, transport).flush();
  assert.equal(transport.posts, 1); assert.equal(f.store.get('outbox', f.run.id)!.state, 'sent');
});

test('repeated daily corrections replace the latest pages without leaving an older report tail', async t => {
  const f = await setup(); t.after(() => f.close()); const transport = new ForumTransport();
  const publisher = new Publisher(f.service, transport);
  f.service.saveRun({...f.run, output: 'First short report'});
  await f.service.tasks.tick(); await publisher.flush();
  assert.equal(transport.messages.size, 1);
  const second = f.service.tasks.runNow(f.task.id, 'source', 'second-correction');
  const secondRun = f.service.getRun(second.attempts[0]!);
  f.service.saveRun({...secondRun, state: 'succeeded', holdsSlot: false, output: 'Long corrected report. '.repeat(200)});
  await f.service.tasks.tick(); await publisher.flush();
  assert(transport.messages.size > 1);
  const third = f.service.tasks.runNow(f.task.id, 'source', 'third-correction');
  const thirdRun = f.service.getRun(third.attempts[0]!);
  f.service.saveRun({...thirdRun, state: 'succeeded', holdsSlot: false, output: 'Final short report'});
  await f.service.tasks.tick(); await publisher.flush();
  assert.equal(transport.posts, 1);
  assert.equal(transport.messages.size, 1);
  assert.match(transport.messages.get('starter')!.content, /Final short report/);
  assert.equal(f.store.get('outbox', thirdRun.id)!.messageIds.length, 1);
});

test('archive deadline survives restart, retries failures and respects destination ownership', async t => {
  const f = await setup(); t.after(() => f.close()); const transport = new ForumTransport(); await new Publisher(f.service, transport).flush();
  const expire = () => f.store.put('outbox', {...f.store.get('outbox', f.run.id)!, archiveAt: Date.now() - 1, archiveCheckedAt: 0});
  await new Publisher(f.service, transport).flush(); assert.equal(transport.archives, 0);
  expire(); transport.ownsForum = false; await new Publisher(f.service, transport).flush(); assert.equal(transport.archives, 0);
  transport.ownsForum = true; transport.failArchive = true; await new Publisher(f.service, transport).flush();
  assert.match(f.store.get('outbox', f.run.id)!.archiveError!, /offline/);
  expire(); transport.failArchive = false; await new Publisher(f.service, transport).flush();
  assert.equal(transport.archives, 1); assert(f.store.get('outbox', f.run.id)!.archivedAt);
  await new Publisher(f.service, transport).flush(); assert.equal(transport.archives, 1);
});

test('forum settings stay in the same project and updates preserve the next scheduled occurrence', async t => {
  const f = await setup(); t.after(() => f.close()); await f.service.bind('other', 'guild', f.other);
  assert.throws(() => f.service.tasks.update(f.task.id, 'source', {forum: {channelId: 'other'}}), /同一项目/);
  const updated = f.service.tasks.update(f.task.id, 'source', {prompt: 'updated'}, f.task.nextAt! + 1000);
  assert.equal(updated.nextAt, f.task.nextAt); assert.equal(updated.leadMinutes, 75); assert.equal(updated.retries, 1); assert.deepEqual(updated.forum, f.task.forum);
  assert.match(f.run.forum!.title, /^\d{4}-\d{2}-\d{2} · arXiv$/);
  f.service.tasks.update(f.task.id, 'source', {forum: null}); assert(f.run.forum); assert.equal(f.service.tasks.get(f.task.id, 'source').forum, undefined);
});

test('report mode keeps failure information visible', async t => {
  const f = await setup(); t.after(() => f.close());
  const formatted = formatRun({...f.run, state: 'failed', output: '', error: 'arXiv unavailable'});
  assert(formatted.parts.join('\n').includes('arXiv unavailable'));
});

test('Discord transport creates a forum starter and authorizes thread sends against both bindings', async t => {
  const {DiscordTransport} = await import('../src/bot/discord.js');
  const {ChannelType} = await import('discord.js');
  const f = await setup(); t.after(() => f.close());
  let sourceOwned = true, sent = 0, archived = false, created: any;
  const thread: any = {id: 'thread', parentId: 'forum', name: f.run.forum!.title, ownerId: 'bot', createdTimestamp: 100,
    isThread: () => true, isSendable: () => true, archived: false,
    fetchStarterMessage: async () => ({id: 'starter'}), send: async () => {sent++; return {id: 'message'};},
    setArchived: async () => {archived = true;}};
  const forum: any = {id: 'forum', type: ChannelType.GuildForum, isThread: () => false, threads: {
    create: async (options: any) => {created = options; return thread;},
    fetchActive: async () => ({threads: new Map([['thread', thread]])}),
    fetchArchived: async () => ({threads: new Map(), hasMore: false}), fetch: async () => thread}};
  const client: any = {user: {id: 'bot'}, isReady: () => true, channels: {fetch: async (id: string) => id === 'thread' ? thread : id === 'forum' ? forum : {isThread: () => false}}};
  const routing: any = {owns: async (channel: string, binding?: string) => channel === 'source' ? sourceOwned && binding === f.run.bindingId : channel === 'forum' && binding === f.run.forum!.bindingId};
  const transport = new DiscordTransport(client, routing);
  const payload: Publication = {content: '完整导读', run: f.run, first: true, permissions: [], nonce: 'nonce'};
  assert.equal((await transport.createForum(payload)).messageId, 'starter');
  assert.equal(created.autoArchiveDuration, 10080); assert.equal(created.message.content, '完整导读'); assert.deepEqual(created.message.allowedMentions.parse, []); assert.equal(created.message.flags, 4);
  assert.equal((await transport.findForum(f.run))!.threadId, 'thread');
  await transport.send('thread', payload); assert.equal(sent, 1);
  sourceOwned = false; await assert.rejects(transport.send('thread', payload), /归属/); assert.equal(sent, 1);
  await transport.archiveForum('thread', f.run.forum!.bindingId); assert(archived);
});
