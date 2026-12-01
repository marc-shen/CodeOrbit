import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { snapshotFile } from '../src/core/files.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './helpers.js';
import { Publisher, type MessageTransport, type Publication } from '../src/bot/publisher.js';
import { splitText } from '../src/bot/format.js';
import { deferred } from '../src/core/util.js';

class Transport implements MessageTransport {
  messages = new Map<string, Publication>(); count = 0; loseAck = false; loseCompletionAck = false; loseFileAck = false; gate?: Promise<void>;
  ready() { return true; }
  async send(_channel: string, payload: Publication) { await this.gate; const id = String(++this.count); this.messages.set(id, payload); if (this.loseAck || this.loseFileAck && payload.file || this.loseCompletionAck && payload.content.includes(' · 状态]')) { this.loseAck = false; this.loseFileAck = false; this.loseCompletionAck = false; throw new Error('lost acknowledgement'); } return id; }
  async edit(_channel: string, id: string, payload: Publication) { this.messages.set(id, payload); }
  async delete(_channel: string, id: string) { this.messages.delete(id); }
  async find(_channel: string, _prefix: string, nonce: string) { return [...this.messages].filter(([, p]) => p.nonce === nonce).map(([id]) => id); }
}

test('outbox recovers a lost send acknowledgement without duplicate messages', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const run = await f.service.shell({sourceId: 'a', userId: 'u', channelId: 'c', command: 'pwd'});
  const transport = new Transport(); transport.loseAck = true; const publisher = new Publisher(f.service, transport);
  await publisher.flush(); assert.equal(f.store.get('outbox', run.id)!.state, 'delivery_uncertain');
  f.store.put('outbox', {...f.store.get('outbox', run.id)!, updatedAt: 0}); await publisher.flush();
  assert.equal(transport.count, 1); assert.equal(f.store.get('outbox', run.id)!.state, 'sent');
  assert.equal(f.store.get('messages', '1')!.runId, run.id);
  f.service.saveRun({...run, state: 'succeeded', output: 'done'}); await publisher.flush(); assert.equal(transport.count, 2);
  f.service.withdraw(run.id); await publisher.flush(); assert.equal(transport.messages.size, 0);
  assert.equal(f.store.get('messages', '1')!.withdrawn, true);
  assert.equal(f.store.get('messages', '2')!.withdrawn, true);
});

test('completion is a separate persistent message after execution ends, recovers a lost acknowledgement and stays linked', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const agent = await f.service.startAgent('c', 'codex', '实现');
  const run = f.service.send({sourceId: 'status', userId: 'u', channelId: 'c', text: 'hello'});
  await f.service.start();
  await until(() => f.executor.jobs.get(run.id)?.begun);
  const transport = new Transport(); const publisher = new Publisher(f.service, transport);
  await publisher.flush(); assert.match(transport.messages.get('1')!.content, /⏳ 正在运行/);
  // A model's final event can precede release of its worker/session lock.
  f.executor.jobs.get(run.id)!.emit({type: 'done', status: 'succeeded'});
  await publisher.flush(); assert.equal(transport.count, 1); assert.match(transport.messages.get('1')!.content, /正在收尾/);
  f.executor.jobs.get(run.id)!.finish(); await until(() => !f.service.getRun(run.id).holdsSlot);
  transport.loseCompletionAck = true; await publisher.flush();
  assert.equal(transport.count, 2); assert.equal(f.store.get('outbox', run.id)!.attemptedCompletion, true);
  f.store.put('outbox', {...f.store.get('outbox', run.id)!, updatedAt: 0});
  await publisher.flush(); assert.equal(transport.count, 2);
  const completionId = f.store.get('outbox', run.id)!.completionMessageId!;
  assert.match(transport.messages.get(completionId)!.content, /✅ 已完成 · 耗时/);
  assert.equal(f.store.get('messages', completionId)!.agentId, agent.id);
  const reply = f.service.send({sourceId: 'reply-status', userId: 'u', channelId: 'c', text: '继续', replyMessageId: completionId});
  assert.equal(reply.agentId, agent.id);
  // A saved state revision / service restart must not produce another receipt.
  f.service.saveRun({...f.service.getRun(run.id)});
  const restarted = new Publisher(f.service, transport); await restarted.flush();
  assert.equal([...transport.messages.values()].filter(p => p.content.includes(' · 状态]')).length, 1);
  f.service.withdraw(run.id); await restarted.flush();
  assert.equal(transport.messages.has(completionId), false);
});

test('close waits for in-flight delivery and publishes the newer cancelled state', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const run = await f.service.shell({sourceId: 'a', userId: 'u', channelId: 'c', command: 'pwd'});
  const gate = deferred<void>(); const transport = new Transport(); transport.gate = gate.promise;
  const publisher = new Publisher(f.service, transport); const flush = publisher.flush();
  f.service.cancel({runId: run.id}); let closed = false; const close = publisher.close().then(() => { closed = true; });
  assert.equal(closed, false); gate.resolve(); await flush; await close;
  assert.match(transport.messages.get('1')!.content, /已取消/);
});

test('Discord chunks preserve Unicode and bound messages including long fence labels', () => {
  for (const text of ['😀中文'.repeat(2000), '```typescript\n' + 'const n = 1;\n'.repeat(1000) + '```', '```' + 'x'.repeat(9000)]) {
    const parts = splitText(text); assert(parts.length > 1);
    for (const p of parts) { assert(p.length <= 1750); assert(p.isWellFormed()); }
  }
});

test('file attachments survive lost acknowledgements, stay reply-linked, and are withdrawn with the task', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const a = await f.service.startAgent('c', 'codex', 'files');
  const run = f.service.send({sourceId: 'files', userId: 'u', channelId: 'c', text: 'send a file'});
  const path = join(f.path, 'result.bin'); writeFileSync(path, Buffer.from([0, 255, 1, 2]));
  const file = await snapshotFile(join(f.root, 'runs', run.id), f.path, path, true); rmSync(path);
  f.service.saveRun({...run, state: 'succeeded', holdsSlot: false, output: 'Result', files: [file]});
  const transport = new Transport(); transport.loseFileAck = true;
  const publisher = new Publisher(f.service, transport); await publisher.flush();
  assert.equal(f.store.get('outbox', run.id)?.attemptedPart, 1);
  f.store.put('outbox', {...f.store.get('outbox', run.id)!, updatedAt: 0});
  const restarted = new Publisher(f.service, transport); await restarted.flush();
  assert.equal(transport.count, 3); assert.equal(f.store.get('outbox', run.id)?.state, 'sent');
  const [messageId, payload] = [...transport.messages].find(([, p]) => p.file)!;
  assert.deepEqual(payload.file?.data, Buffer.from([0, 255, 1, 2])); assert.equal(payload.file?.name, 'result.bin');
  assert.equal(f.store.get('messages', messageId)?.agentId, a.id);
  await f.service.startAgent('c', 'codex', 'other');
  assert.equal(f.service.send({sourceId: 'file-reply', userId: 'u', channelId: 'c', text: 'continue', replyMessageId: messageId}).agentId, a.id);
  f.service.withdraw(run.id); await restarted.flush();
  assert(![...transport.messages.values()].some(p => p.run.id === run.id)); assert.equal(f.store.get('messages', messageId)?.withdrawn, true);
});

test('withdrawing during file download prevents a later attachment upload', async t => {
  const f = fixture(); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const run = f.service.sendFile({channelId: 'c', userId: 'u', sourceId: 'file', path: 'file'});
  writeFileSync(join(f.path, 'file'), 'CONTENT'); const file = await snapshotFile(join(f.root, 'runs', run.id), f.path, 'file', false);
  f.service.saveRun({...run, state: 'succeeded', files: [file]});
  const gate = deferred<void>(); let reading = false; const original = f.service.fileData.bind(f.service);
  f.service.fileData = async (...args) => { reading = true; await gate.promise; return original(...args); };
  const transport = new Transport(), publisher = new Publisher(f.service, transport), flush = publisher.flush();
  await until(() => reading); f.service.withdraw(run.id); gate.resolve(); await flush; await publisher.flush();
  assert.equal(transport.count, 1); assert.equal(transport.messages.size, 0);
});

test('publication pauses after channel reassignment, including ownership lost during attachment download', async t => {
  const {OwnershipChangedError} = await import('../src/bot/routing.js');
  const f = fixture(); await f.service.bind('channel', 'guild', f.path);
  const run = f.service.sendFile({channelId: 'channel', sourceId: 'owned-file', userId: 'owner', path: 'report.txt'});
  f.store.put('runs', {...run, state: 'succeeded', holdsSlot: false, files: [{id: '00000000-0000-4000-8000-000000000001', name: 'report.txt', size: 1, sha256: '0'.repeat(64)}]});
  let owns = false, sends = 0, failClaim = false;
  const transport: any = {ready: () => true, owns: async () => owns, find: async () => [], delete: async () => {}, edit: async () => {}, send: async () => { if (failClaim) throw new OwnershipChangedError(); sends++; return 'm' + sends; }};
  const publisher = new Publisher(f.service, transport); t.after(async () => { await publisher.close(); await f.close(); });
  await publisher.flush(); assert.equal(sends, 0);
  owns = true; failClaim = true; await publisher.flush(); assert.equal(sends, 0); assert.equal(f.store.get('outbox', run.id)!.attemptedPart, undefined); assert.equal(f.store.get('outbox', run.id)!.state, 'pending');
  failClaim = false; f.service.fileData = async () => { owns = false; return Buffer.from('x'); };
  await publisher.flush(); assert.equal(sends, 1, 'Only text before the rebind was sent; the file and completion stay pending');
});
