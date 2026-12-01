import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { REST, Routes } from 'discord.js';
import { call } from '../src/api.js';
import { loadConfig } from '../src/config/index.js';
import { finishedStates, type Run, type Outbox, type Agent } from '../src/core/types.js';
import { permissionModeSchema, permissionLabel } from '../src/core/permissions.js';
import { id, sleep } from '../src/core/util.js';

const [channel, host, path] = process.argv.slice(2);
if (!channel || !host || !path || !process.argv.includes('--allow-send')) throw new Error('Usage: npm run smoke:discord-hosts -- CHANNEL HOST REMOTE_PATH --allow-send [--native-command] [--allow-model] [--permission yolo|approval|read-only]');
const permissionIndex = process.argv.indexOf('--permission');
const permission = permissionModeSchema.parse(permissionIndex < 0 ? 'read-only' : process.argv[permissionIndex + 1]);
const config = loadConfig(); const rest = new REST().setToken(config.discord.token!);
const runs: Run[] = [];
const createdAgentIds = new Set<string>();
let previousDefault: Agent | undefined;
function outbox(runId: string): Outbox | undefined {
  const db = new DatabaseSync(join(config.dataDir, 'state.sqlite'), {readOnly: true});
  try { const row = db.prepare('SELECT data FROM outbox WHERE id=?').get(runId) as {data: string} | undefined; return row ? JSON.parse(row.data) : undefined; }
  finally { db.close(); }
}
async function wait(run: Run): Promise<Run> {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const current = await call<Run>(config.dataDir, 'run', {run: run.id});
    if (finishedStates.has(current.state) && !current.holdsSlot) return current;
    await sleep(300);
  }
  throw new Error('Remote Discord smoke timed out');
}
async function publication(runId: string) {
  for (let i = 0; i < 100; i++) {
    const box = outbox(runId);
    if (box?.state === 'sent' && box.revision === box.sentRevision && box.completionMessageId) return box;
    await sleep(300);
  }
  throw new Error('Discord delivery not confirmed');
}
try {
  const target: any = await rest.get(Routes.channel(channel)); assert(config.discord.guildIds.includes(target.guild_id));
  await call(config.dataDir, 'bind', {channel, guild: target.guild_id, host, path});
  const before: any = await call(config.dataDir, 'status', {channel});
  previousDefault = before.agents.find((agent: Agent) => agent.id === before.binding.defaultAgentId);
  const initial = await call<Run>(config.dataDir, 'sh', {channel, command: 'printf "CODEORBIT_REMOTE_DISCORD_OK\\n"; pwd; uname -s'}); runs.push(initial);
  const completed = await wait(initial); assert.equal(completed.state, 'succeeded', completed.error); assert.equal(completed.hostId, host); assert(completed.output.includes(path));
  const box = await publication(initial.id);
  const message: any = await rest.get(Routes.channelMessage(channel, box.messageIds[0]!));
  const notice: any = await rest.get(Routes.channelMessage(channel, box.completionMessageId!));
  assert.match(message.content, /CODEORBIT_REMOTE_DISCORD_OK/); assert(message.content.includes(host)); assert.match(notice.content, /已完成/);
  console.log('PASS remote worker → gateway → real Discord result and completion');
  if (process.argv.includes('--native-command')) {
    const agent = await call<Agent>(config.dataDir, 'agent.start', {channel, backend: 'claude', permission: 'approval', name: 'studio-smoke-' + id().slice(0, 8)});
    createdAgentIds.add(agent.id);
    const info: any = await call(config.dataDir, 'agent.commands', {channel, agent: agent.name});
    assert(info.commands.some((c: any) => c.name === 'rename'), 'Remote Claude does not advertise rename');
    const native = await call<Run>(config.dataDir, 'agent.command', {channel, agent: agent.name, name: 'rename', arguments: 'CodeOrbit studio Discord smoke'}); runs.push(native);
    const result = await wait(native); assert.equal(result.state, 'succeeded', result.error);
    await publication(native.id); console.log('PASS remote Claude native rename and Discord delivery');
  }
  if (process.argv.includes('--allow-model')) {
    const agent = await call<Agent>(config.dataDir, 'agent.start', {channel, backend: 'codex', permission, name: 'studio-verify-' + id().slice(0, 8)});
    createdAgentIds.add(agent.id);
    const info: any = await call(config.dataDir, 'model', {channel, agent: agent.name, refresh: true});
    const model = info.catalog.models.find((m: any) => m.id === info.catalog.defaults.model) ?? info.catalog.models[0];
    await call(config.dataDir, 'model.set', {channel, agent: agent.name, model: model.id, effort: model.efforts.includes('low') ? 'low' : model.defaultEffort});
    const prompt = await call<Run>(config.dataDir, 'send', {channel, agent: agent.name, text: 'Do not use tools or change files. Reply only with CODEORBIT_STUDIO_DISCORD_CODEX_OK.'}); runs.push(prompt);
    const result = await wait(prompt); assert.equal(result.state, 'succeeded', result.error); assert.match(result.output, /CODEORBIT_STUDIO_DISCORD_CODEX_OK/); assert.equal(result.observedSettings?.model, model.id);
    const resultBox = await publication(prompt.id);
    const body: any = await rest.get(Routes.channelMessage(channel, resultBox.messageIds[0]!));
    const receipt: any = await rest.get(Routes.channelMessage(channel, resultBox.completionMessageId!));
    assert.equal(result.permissionMode, permission); assert(body.content.includes(permissionLabel(permission)));
    assert.match(body.content, /CODEORBIT_STUDIO_DISCORD_CODEX_OK/); assert(body.content.includes(host)); assert.match(receipt.content, /已完成/);
    const usage: any = await call(config.dataDir, 'usage', {channel, agent: agent.name}); assert(usage.latest.usage.turn.inputTokens > 0);
    console.log(JSON.stringify({check: 'remote Codex inference, actual model, usage and real Discord delivery', passed: true, permission, model: result.observedSettings?.model, nativeSession: result.nativeSessionId, inputTokens: usage.latest.usage.turn.inputTokens, quotaWindows: usage.quota?.windows?.length ?? 0}));
  }
  console.log(JSON.stringify({passed: true, host, channel, remotePath: path, inbound: 'local control API, not simulated Discord user messages'}));
} finally {
  for (const run of runs) {
    let current = await call<Run>(config.dataDir, 'run', {run: run.id});
    if (!finishedStates.has(current.state) || current.holdsSlot) { await call(config.dataDir, 'cancel', {run: run.id}); current = await wait(run); }
    if (!current.holdsSlot) await call(config.dataDir, 'withdraw', {run: run.id});
  }
  for (let i = 0; i < 100; i++) {
    if (runs.every(run => { const box = outbox(run.id); return box?.state === 'sent' && box.revision === box.sentRevision && !box.messageIds.length && !box.completionMessageId; })) break;
    if (i === 99) throw new Error('Test message cleanup not confirmed');
    await sleep(300);
  }
  if (previousDefault) {
    const latest: any = await call(config.dataDir, 'status', {channel});
    if (latest.project?.hostId === host && latest.project?.path === path && createdAgentIds.has(latest.binding?.defaultAgentId)) await call(config.dataDir, 'switch', {channel, agent: previousDefault.name});
  }
}
