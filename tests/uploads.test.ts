import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Events } from 'discord.js';
import { DiscordBot } from '../src/bot/discord.js';
import { receiveDiscordAttachments, verifyReceivedFiles, uploadDirectory, type DiscordAttachment } from '../src/core/uploads.js';
import { maxFileBytes } from '../src/core/files.js';
import { fixture, until } from './helpers.js';
import { deferred } from '../src/core/util.js';

const attachment = (id = '123', name = '说明.txt', data = Buffer.from('中文附件\n')): DiscordAttachment => ({id, name, size: data.length, contentType: 'text/plain', url: `https://cdn.discordapp.com/attachments/456/${id}/file.txt?ex=signature`});
const fetcher = (data = Buffer.from('中文附件\n')): typeof fetch => async (_url, options) => {
  assert.equal(options?.redirect, 'error'); assert.equal(options?.headers, undefined);
  return new Response(data, {headers: {'content-length': String(data.length)}});
};

test('uploads preserve bytes, isolate names, use private files and remain Git-ignored without editing the project', async t => {
  const f = fixture(); t.after(() => f.close());
  const data = Buffer.from([0, 255, 128, 1, 10]);
  const files = await receiveDiscordAttachments(f.path, [attachment('1', '../../截图`\n.png', data), attachment('2', '../../截图`\n.png', data)], fetcher(data));
  assert.equal(files.length, 2); assert.notEqual(files[0]!.path, files[1]!.path);
  for (const file of files) {
    assert.equal(dirname(dirname(file.path)), join(f.path, uploadDirectory));
    assert.deepEqual(readFileSync(file.path), data); assert.equal(statSync(file.path).mode & 0o777, 0o600);
    assert(!file.name.includes('/')); assert(!file.name.includes('\n')); assert(!JSON.stringify(file).includes('signature'));
  }
  verifyReceivedFiles(f.path, files);
  execFileSync('git', ['init', '-q', f.path]);
  const ignored = execFileSync('git', ['check-ignore', ...files.map(file => file.path)], {cwd: f.path, encoding: 'utf8'});
  assert.equal(ignored.trim().split('\n').length, 2); assert(!existsSync(join(f.path, '.gitignore')));
  const empty = await receiveDiscordAttachments(f.path, [attachment('3', '.env', Buffer.alloc(0))], fetcher(Buffer.alloc(0)));
  assert.equal(statSync(empty[0]!.path).size, 0);
  writeFileSync(files[0]!.path, 'changed'); assert.throws(() => verifyReceivedFiles(f.path, files), /被修改/);
});

test('uploads reject untrusted URLs, oversized files and excessive batches before fetching or writing', async t => {
  const f = fixture(); t.after(() => f.close()); let requests = 0;
  const noFetch: typeof fetch = async () => { requests++; throw new Error('must not fetch'); };
  for (const url of ['http://cdn.discordapp.com/attachments/456/123/a', 'https://localhost/attachments/456/123/a', 'https://cdn.discordapp.com.evil.test/attachments/456/123/a', 'https://cdn.discordapp.com@localhost/attachments/456/123/a', 'https://cdn.discordapp.com:444/attachments/456/123/a', 'https://cdn.discordapp.com/attachments/456/999/a', 'https://cdn.discordapp.com/assets/a']) {
    await assert.rejects(receiveDiscordAttachments(f.path, [{...attachment(), url}], noFetch), /只能接收/);
  }
  await assert.rejects(receiveDiscordAttachments(f.path, [{...attachment(), size: maxFileBytes + 1}], noFetch), /10 MiB/);
  await assert.rejects(receiveDiscordAttachments(f.path, Array.from({length: 6}, (_, i) => attachment(String(i))), noFetch), /5 个/);
  await assert.rejects(receiveDiscordAttachments(f.path, [attachment(), attachment()], noFetch), /重复/);
  assert.equal(requests, 0); assert(!existsSync(join(f.path, uploadDirectory)));
});

test('download errors and lying lengths reject the whole message and clean up partial files', async t => {
  const f = fixture(); t.after(() => f.close());
  const responses: (() => Response)[] = [
    () => new Response('no', {status: 403}),
    () => new Response('long', {headers: {'content-length': '99'}}),
    () => new Response('way too long'),
    () => new Response('x'),
  ];
  for (const response of responses) {
    let count = 0;
    await assert.rejects(receiveDiscordAttachments(f.path, [attachment('1', 'ok', Buffer.from('ok')), attachment('2', 'bad', Buffer.from('ok'))], async () => ++count === 1 ? new Response('ok') : response()));
    assert.deepEqual(readdirSync(join(f.path, uploadDirectory)), ['.gitignore']);
  }
  await assert.rejects(receiveDiscordAttachments(f.path, [attachment()], async () => { throw new Error('https://cdn.discordapp.com/?secret=not-to-log'); }), error => !String(error).includes('not-to-log'));
});

test('uploads refuse symlink destinations and changed ignore rules', async t => {
  const f = fixture(); t.after(() => f.close());
  symlinkSync(f.other, join(f.path, uploadDirectory));
  await assert.rejects(receiveDiscordAttachments(f.path, [attachment()], fetcher()), /不能是符号链接/);
  assert.deepEqual(readdirSync(f.other), []);
  mkdirSync(join(f.other, uploadDirectory)); writeFileSync(join(f.other, uploadDirectory, '.gitignore'), '!*.txt\n');
  await assert.rejects(receiveDiscordAttachments(f.other, [attachment()], fetcher()), /忽略规则/);
});

function setup(t: test.TestContext, receive = receiveDiscordAttachments) {
  const f = fixture(); t.after(() => f.close()); let owned = true;
  const bot = new DiscordBot(f.service, {
    owns: async (channel, bindingId) => owned && f.store.all('bindings').some(b => b.active && b.channelId === channel && (!bindingId || b.id === bindingId)),
    bind: async (channel, guild, path) => f.service.bind(channel, guild, path), unbind: async channel => f.service.unbind(channel),
  }, receive);
  t.after(() => bot.close()); const errors: string[] = [];
  const send = (id: string, text = '', options: {reply?: string; user?: string; bot?: boolean} = {}) => {
    bot.client.emit(Events.MessageCreate, {id, content: text, author: {id: options.user ?? 'owner', bot: options.bot ?? false}, guildId: 'guild', channelId: 'channel',
      attachments: new Map([['123', attachment()]]), reference: options.reply ? {messageId: options.reply} : undefined,
      fetchReference: async () => ({author: {id: 'bot'}, content: '旧回复'}), reply: async (value: {content: string}) => { errors.push(value.content); return {id: 'error-' + id}; },
    } as any);
  };
  const drain = () => f.service.commands.run('channel', async () => {});
  return {...f, bot, send, drain, errors, disown: () => { owned = false; }};
}

test('Discord attaches local paths to default, prefix-only and reply targets, persists metadata and deduplicates', async t => {
  let downloads = 0;
  const f = setup(t, (cwd, files) => { downloads++; return receiveDiscordAttachments(cwd, files, fetcher()); });
  await f.service.bind('channel', 'guild', f.path);
  const a = await f.service.startAgent('channel', 'codex', '实现'), b = await f.service.startAgent('channel', 'claude', '测试');
  f.send('1'); await f.drain();
  const run = f.store.all('runs')[0]!; assert.equal(run.agentId, b.id); assert.match(run.input, /请查看我上传的文件/);
  assert(run.input.includes(run.inputFiles![0]!.path)); assert.deepEqual(f.store.get('interactions', 'message:1')!.inputFiles, run.inputFiles);
  assert(!JSON.stringify(f.store.get('interactions', 'message:1')).includes('signature'));
  f.send('1'); await f.drain(); assert.equal(downloads, 1); assert.equal(f.store.all('runs').length, 1);
  f.send('2', 'codex-实现>'); await f.drain(); assert.equal(f.store.all('runs')[1]!.agentId, a.id);
  f.store.put('messages', {id: 'old', channelId: 'channel', agentId: a.id, runId: run.id, text: '旧回复'});
  f.send('3', '分析附件', {reply: 'old'}); await f.drain(); assert.equal(f.store.all('runs')[2]!.agentId, a.id);
  assert.equal(f.service.binding('channel').defaultAgentId, b.id); assert.deepEqual(f.errors, []);
});

test('unauthorized, unbound, non-owner and missing-agent messages never download attachments', async t => {
  let downloads = 0;
  const f = setup(t, async () => { downloads++; return []; });
  f.send('unbound'); await f.drain();
  await f.service.bind('channel', 'guild', f.path);
  f.send('denied', '', {user: 'stranger'}); f.send('bot', '', {bot: true}); f.send('missing'); await f.drain();
  assert.equal(f.errors.length, 1); assert.match(f.errors[0]!, /先开启/);
  f.disown(); f.send('other-device'); await f.drain(); assert.equal(downloads, 0); assert.equal(f.store.all('runs').length, 0);
});

test('default changes during download preserve the captured target, and rebinds never enqueue stale inputs', async t => {
  const gate = deferred<void>(); let downloads = 0;
  const f = setup(t, async (cwd, files) => { downloads++; await gate.promise; return receiveDiscordAttachments(cwd, files, fetcher()); });
  await f.service.bind('channel', 'guild', f.path);
  const a = await f.service.startAgent('channel', 'codex', '实现'), b = await f.service.startAgent('channel', 'codex', '测试');
  f.send('1'); await until(() => downloads === 1); f.service.switch('channel', a.id); gate.resolve(); await f.drain();
  assert.equal(f.store.all('runs')[0]!.agentId, b.id);
  const gate2 = deferred<void>(); const f2 = setup(t, async (cwd, files) => { await gate2.promise; return receiveDiscordAttachments(cwd, files, fetcher()); });
  await f2.service.bind('channel', 'guild', f2.path); await f2.service.startAgent('channel', 'codex', '实现');
  f2.send('2'); await until(() => f2.store.get('interactions', 'message:2')?.preparedInput);
  await f2.service.bind('channel', 'guild', f2.other); gate2.resolve(); await f2.drain();
  assert.equal(f2.store.all('runs').length, 0); assert.deepEqual(f2.errors, []);
});

test('replayed receipts reuse downloaded files and the captured session after an interrupted enqueue', async t => {
  let downloads = 0;
  const f = setup(t, (cwd, files) => { downloads++; return receiveDiscordAttachments(cwd, files, fetcher()); });
  await f.service.bind('channel', 'guild', f.path);
  const a = await f.service.startAgent('channel', 'codex', '实现'), b = await f.service.startAgent('channel', 'codex', '测试');
  const original = f.service.sendPrepared.bind(f.service);
  f.service.sendPrepared = () => { throw new Error('simulated interruption'); };
  f.send('1', '分析'); await f.drain(); assert.equal(f.store.all('runs').length, 0);
  f.service.sendPrepared = original; f.service.switch('channel', a.id);
  f.send('1', '分析'); await f.drain();
  assert.equal(downloads, 1); assert.equal(f.store.all('runs')[0]!.agentId, b.id);
});

test('failed downloads produce a public failure receipt and no agent task', async t => {
  const f = setup(t, async () => { throw new Error('附件下载失败，请重新上传。'); });
  await f.service.bind('channel', 'guild', f.path); await f.service.startAgent('channel', 'codex');
  f.send('1', '读取附件'); await f.drain(); assert.equal(f.store.all('runs').length, 0);
  assert.match(f.errors[0]!, /下载失败/); assert.equal(f.store.get('interactions', 'message:1')!.state, 'failed');
});
