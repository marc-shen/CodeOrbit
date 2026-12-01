import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { REST, Routes } from 'discord.js';
import { loadConfig } from '../src/config/index.js';
import { call } from '../src/api.js';
import { shellQuote } from '../src/hosts/ssh.js';
import { finishedStates, type Run, type Outbox, type Agent } from '../src/core/types.js';
import { id, sleep } from '../src/core/util.js';

const channel = process.argv[2];
if (!channel || !process.argv.includes('--allow-send')) throw new Error('Usage: npm run smoke:files -- CHANNEL --allow-send [--allow-model] (uses the channel binding, sends and withdraws test attachments)');
const config = loadConfig(), rest = new REST().setToken(config.discord.token!);
const runs: Run[] = [], suffix = id().slice(0, 8), folder = `codeorbit-file-smoke-${suffix}`;
const report = Buffer.from('# CodeOrbit 文件测试\n\n中文内容、空格文件名和 UTF-8。\n');
const binary = Buffer.from(Array.from({length: 600000}, (_, i) => i % 256));
let directory: string | undefined, node: string | undefined, created = false, previousDefault: Agent | undefined, agent: Agent | undefined;
const box = (runId: string): Outbox | undefined => {
  const db = new DatabaseSync(join(config.dataDir, 'state.sqlite'), {readOnly: true});
  try { const row = db.prepare('SELECT data FROM outbox WHERE id=?').get(runId) as {data: string} | undefined; return row ? JSON.parse(row.data) : undefined; } finally { db.close(); }
};
async function wait(run: Run): Promise<Run> {
  const end = Date.now() + 180000;
  while (Date.now() < end) { const current = await call<Run>(config.dataDir, 'run', {run: run.id}); if (finishedStates.has(current.state) && !current.holdsSlot) return current; await sleep(200); }
  throw new Error('File smoke timed out');
}
async function published(run: Run): Promise<Outbox> {
  for (let i = 0; i < 200; i++) { const current = box(run.id); if (current?.state === 'sent' && current.revision === current.sentRevision && current.completionMessageId) return current; await sleep(200); }
  throw new Error('Attachment delivery not confirmed: ' + (box(run.id)?.error ?? 'pending'));
}
async function shell(code: string): Promise<void> {
  const run = await call<Run>(config.dataDir, 'sh', {channel, command: `${shellQuote(node!)} -e ${shellQuote(code)}`}); runs.push(run);
  const result = await wait(run); assert.equal(result.state, 'succeeded', result.error ?? result.output); await published(run);
}
async function verify(run: Run, expected: Map<string, Buffer>): Promise<void> {
  const result = await wait(run); assert.equal(result.state, 'succeeded', result.error); assert.deepEqual(result.fileErrors, []);
  assert.equal(result.files?.length, expected.size);
  const sent = await published(run), attachments: any[] = [];
  for (const messageId of sent.messageIds) { const message: any = await rest.get(Routes.channelMessage(channel!, messageId)); attachments.push(...message.attachments); }
  assert.equal(attachments.length, expected.size);
  for (const attachment of attachments) {
    const response = await fetch(attachment.url); assert(response.ok);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected.get(attachment.title ?? attachment.filename));
  }
  console.log(JSON.stringify({passed: true, mode: run.kind, host: result.hostId ?? 'local', files: attachments.map(a => ({name: a.title ?? a.filename, filename: a.filename, bytes: a.size}))}));
}
try {
  const target: any = await rest.get(Routes.channel(channel)); assert(config.discord.guildIds.includes(target.guild_id));
  const status: any = await call(config.dataDir, 'status', {channel}); assert(status.binding && status.project, 'Bind the test channel first');
  previousDefault = status.agents.find((a: Agent) => a.id === status.binding.defaultAgentId);
  const host = status.project.hostId ?? 'local'; node = host === 'local' ? process.execPath : status.hosts.find((h: any) => h.id === host).node;
  directory = join(status.project.path, folder);
  await shell(`const fs = require('node:fs'); fs.mkdirSync(${JSON.stringify(directory)}); fs.writeFileSync(${JSON.stringify(join(directory, '报告 文件.md'))}, Buffer.from(${JSON.stringify(report.toString('base64'))}, 'base64')); fs.writeFileSync(${JSON.stringify(join(directory, 'bytes.bin'))}, Buffer.from(Array.from({length:600000}, (_,i) => i % 256)));`);
  created = true;
  const manual = await call<Run>(config.dataDir, 'file', {channel, path: `${folder}/bytes.bin`}); runs.push(manual);
  await verify(manual, new Map([['bytes.bin', binary]]));
  if (process.argv.includes('--allow-model')) {
    agent = await call<Agent>(config.dataDir, 'agent.start', {channel, backend: 'codex', name: `files-${suffix}`, permission: 'read-only'});
    const info: any = await call(config.dataDir, 'model', {channel, agent: agent.name});
    const model = info.catalog.models.find((m: any) => m.id === 'gpt-6.2-sol') ?? info.catalog.models[0];
    await call(config.dataDir, 'model.set', {channel, agent: agent.name, model: model.id, effort: model.efforts.includes('low') ? 'low' : model.defaultEffort});
    const run = await call<Run>(config.dataDir, 'send', {channel, agent: agent.name, text: `请将项目中已有的两个文件 ${folder}/报告 文件.md 和 ${folder}/bytes.bin 以附件发送到本 Discord 频道。不要修改或重新生成文件，简短说明即可。`}); runs.push(run);
    await verify(run, new Map([['报告 文件.md', report], ['bytes.bin', binary]]));
  }
} finally {
  for (const run of runs) { const current = await call<Run>(config.dataDir, 'run', {run: run.id}); if (!finishedStates.has(current.state) || current.holdsSlot) { await call(config.dataDir, 'cancel', {run: run.id}); await wait(run); } }
  if (created && directory) await shell(`require('node:fs').rmSync(${JSON.stringify(directory)}, {recursive:true, force:true});`);
  for (const run of runs) await call(config.dataDir, 'withdraw', {run: run.id});
  for (let i = 0; i < 200; i++) { if (runs.every(run => { const b = box(run.id); return b?.state === 'sent' && b.revision === b.sentRevision && !b.messageIds.length && !b.completionMessageId; })) break; if (i === 199) throw new Error('File test cleanup not confirmed'); await sleep(200); }
  if (previousDefault && agent) { const status: any = await call(config.dataDir, 'status', {channel}); if (status.binding?.defaultAgentId === agent.id) await call(config.dataDir, 'switch', {channel, agent: previousDefault.name}); }
}
