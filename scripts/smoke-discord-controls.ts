import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { loadConfig } from '../src/config/index.js';
import { DiscordBot, DiscordTransport } from '../src/bot/discord.js';
import { Publisher } from '../src/bot/publisher.js';
import { fixture } from '../tests/helpers.js';
import { id } from '../src/core/util.js';

const channelId = process.argv[2];
if (!channelId || !process.argv.includes('--allow-send')) throw new Error('Usage: npm run smoke:discord-controls -- CHANNEL_ID --allow-send');
const config = loadConfig(); const f = fixture();
const client = new Client({intents: [GatewayIntentBits.Guilds]});
const transport = new DiscordTransport(client); const publisher = new Publisher(f.service, transport);
const bot = new DiscordBot(f.service); const messageIds = new Set<string>();
try {
  const ready = once(client, Events.ClientReady); await client.login(config.discord.token); await ready;
  const channel = await client.channels.fetch(channelId);
  assert(channel?.isSendable() && 'guildId' in channel && config.discord.guildIds.includes(channel.guildId));
  f.config.discord.guildIds = [channel.guildId]; f.config.discord.allowedUserIds = ['synthetic-smoke'];
  await f.service.bind(channelId, channel.guildId, f.path); const agent = await f.service.startAgent(channelId, 'codex', '功能测试');
  // These are synthetic interaction objects, not Discord user interactions.
  // The handlers and outgoing send/edit calls are the production implementation.
  const base = {channelId, guildId: channel.guildId, user: {id: 'synthetic-smoke'}, deferred: true, isRepliable: () => true, isAutocomplete: () => false};
  async function slash(commandName: string, values: Record<string, string> = {}, sub = '') {
    let message: any;
    await (bot as any).interaction({...base, id: id(), commandName, isChatInputCommand: () => true,
      options: {data: [], getString: (key: string) => values[key] ?? null, getSubcommand: () => sub, getBoolean: () => false},
      deferReply: async () => { message = await channel!.send({content: 'CodeOrbit 自动化功能验证样例…', allowedMentions: {parse: []}}); messageIds.add(message.id); },
      editReply: async (options: any) => { message = await message.edit(options); return message; }});
    return message;
  }
  const menu = await slash('model'); assert(menu.components.length);
  const selection = menu.components[0].components[0].customId;
  await (bot as any).interaction({...base, id: id(), message: menu, customId: selection, values: ['1'], isChatInputCommand: () => false, isButton: () => false, isStringSelectMenu: () => true,
    deferUpdate: async () => {}, editReply: (options: any) => menu.edit(options)});
  const selected = await channel.messages.fetch({message: menu.id, force: true}); assert.match(selected.content, /model-b/); assert.equal(selected.components.length, 0);
  assert.equal(f.service.binding(channelId).defaultAgentId, agent.id);
  const commandList = await slash('agent', {}, 'commands'); assert.match(commandList.content, /compact/);
  const submitted = await slash('agent', {name: 'compact'}, 'command'); assert.match(submitted.content, /已提交原生命令/);
  const run = f.store.all('runs')[0]!;
  const usage = {turn: {inputTokens: 120, outputTokens: 30, costUsd: 0.001}, session: {inputTokens: 500, outputTokens: 80}, contextTokens: 300, contextWindow: 1000, observedAt: Date.now()};
  f.service.saveRun({...run, state: 'succeeded', holdsSlot: false, finishedAt: Date.now(), output: '自动化样例：原生命令完成。', usage, observedSettings: {model: 'model-b'}});
  f.store.put('agents', {...f.service.targetAgent(channelId), usage, observedSettings: {model: 'model-b'}});
  await publisher.flush();
  const report = await slash('usage'); assert.match(report.content, /输入 120/); assert.match(report.content, /账号配额/);
  const box = f.store.get('outbox', run.id)!; assert(box.completionMessageId);
  const completed = await channel.messages.fetch({message: box.completionMessageId, force: true}); assert.match(completed.content, /费用估算/);
  f.service.withdraw(run.id); await publisher.flush();
  console.log(JSON.stringify({passed: true, channelId, checks: ['model selector real send/edit', 'native command list and submission handlers', 'usage rendering', 'completion token summary', 'persistent records and withdrawal'], simulatedInbound: true}));
} finally {
  await publisher.close(); await bot.close();
  for (const box of f.store.all('outbox')) for (const messageId of [...box.messageIds, box.completionMessageId]) if (messageId) messageIds.add(messageId);
  for (const messageId of messageIds) await transport.delete(channelId, messageId).catch(() => {});
  client.destroy(); await f.close();
}
