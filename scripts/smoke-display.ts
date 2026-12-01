import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { loadConfig } from '../src/config/index.js';
import { Service } from '../src/core/service.js';
import { Store } from '../src/store/store.js';
import { id } from '../src/core/util.js';
import type { Run } from '../src/core/types.js';
import { DiscordTransport } from '../src/bot/discord.js';
import { Publisher } from '../src/bot/publisher.js';

const channelId = process.argv[2];
if (!channelId || !process.argv.includes('--allow-send')) throw new Error('Usage: tsx scripts/smoke-display.ts CHANNEL_ID --allow-send');
const config = loadConfig();
const root = mkdtempSync(join(tmpdir(), 'codeorbit-display-'));
const store = new Store(join(root, 'state.sqlite'));
// Isolated, explicitly synthetic runs test display without running a model or
// touching the live daemon's bindings, queue or database.
const service = new Service({...config, dataDir: root, discord: {...config.discord, enabled: false}}, store);
const client = new Client({intents: [GatewayIntentBits.Guilds]});
const transport = new DiscordTransport(client);
const publisher = new Publisher(service, transport);
const agentId = id();
store.put('agents', {id: agentId, name: 'codex-排版测试', channelId, projectId: 'demo', backend: 'codex', storageIdentity: 'display-test', state: 'ready', createdAt: Date.now()});
const sample = '## 排版验证\n\n这是**重点**，保留 [Discord 文档](https://docs.discord.com)。\n\n| 项目 | 状态 | 说明 |\n| --- | --- | --- |\n| 会话恢复 | 完成 | 原会话继续 |\n| 消息存储 | 完成 | `SQLite` |\n\n```ts\nconst message = "hello";\n```\n';
const base: Run = {id: id(), number: Date.now(), sourceId: id(), channelId, userId: 'display-smoke', projectId: 'demo', agentId, cwd: root, kind: 'agent', input: '自动化排版验证样例', output: '', state: 'running', holdsSlot: true, generation: id(), createdAt: Date.now(), startedAt: Date.now()};
try {
  const ready = once(client, Events.ClientReady); await client.login(config.discord.token); await ready;
  const channel = await client.channels.fetch(channelId);
  assert(channel?.isSendable() && 'guildId' in channel && config.discord.guildIds.includes(channel.guildId), 'Use an authorized guild channel');
  const read = (messageId: string) => channel.messages.fetch({message: messageId, force: true});
  service.saveRun(base); await publisher.flush();
  const firstId = store.get('outbox', base.id)!.messageIds[0]!;
  assert.match((await read(firstId)).content, /⏳ 正在运行/);
  service.saveRun({...base, output: sample + '\n' + '保留 **粗体** 和 `行内代码`，并验证长回复的每段状态。\n'.repeat(80)});
  await publisher.flush();
  const streaming = store.get('outbox', base.id)!;
  assert(streaming.messageIds.length > 1); assert.equal(streaming.messageIds[0], firstId);
  for (const messageId of streaming.messageIds) assert.match((await read(messageId)).content, /⏳ 正在运行/);
  const content = (await read(firstId)).content; assert.match(content, /状态：完成/); assert.doesNotMatch(content, /\| ---/); assert.match(content, /```ts/);
  service.saveRun({...service.getRun(base.id), state: 'succeeded', holdsSlot: false, finishedAt: Date.now()}); await publisher.flush();
  const completed = store.get('outbox', base.id)!;
  assert(completed.completionMessageId); assert.match((await read(completed.completionMessageId)).content, /✅ 已完成 · 耗时/);
  assert.equal(completed.state, 'sent');
  const long: Run = {...base, id: id(), sourceId: id(), number: base.number + 1, state: 'succeeded', holdsSlot: false, finishedAt: Date.now(), output: sample.repeat(100)};
  service.saveRun(long); await publisher.flush();
  const longMessages = await Promise.all(store.get('outbox', long.id)!.messageIds.map(read));
  assert(longMessages.some(m => [...m.attachments.values()].some(a => a.name.endsWith('.md'))));
  for (const run of [base, long]) {
    const box = store.get('outbox', run.id)!;
    const ids = [...box.messageIds, box.completionMessageId!];
    service.withdraw(run.id); await publisher.flush();
    for (const messageId of ids) await assert.rejects(read(messageId), (error: any) => error.code === 10008);
  }
  console.log(JSON.stringify({passed: true, channelId, checks: ['running status on every chunk', 'streaming edits', 'table conversion', 'Markdown and code', 'separate completion receipt', 'original md attachment', 'withdraw results and receipt']}));
} finally {
  await publisher.close();
  for (const box of store.all('outbox')) for (const messageId of [...box.messageIds, box.completionMessageId].filter((v): v is string => Boolean(v))) await transport.delete(channelId, messageId).catch(() => {});
  client.destroy(); await service.close(); store.close(); rmSync(root, {recursive: true, force: true});
}
