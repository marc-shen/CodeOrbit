import assert from 'node:assert/strict';
import { mkdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '../src/config/index.js';
import { call } from '../src/api.js';
import { id, sleep } from '../src/core/util.js';
import { finishedStates, type Agent, type Run, type SessionPage } from '../src/core/types.js';

const channel = process.argv[2];
if (!channel || !process.argv.includes('--allow-send')) throw new Error('Usage: npm run smoke:discord -- CHANNEL_ID --allow-send');
const config = loadConfig();
const directory = resolve('.codeorbit/test-project'); mkdirSync(directory, {recursive: true});
async function discord(path: string): Promise<any> {
  const response = await fetch(`https://discord.com/api/v10${path}`, {headers: {Authorization: `Bot ${config.discord.token}`}, signal: AbortSignal.timeout(15000)});
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Discord ${response.status}`);
  return response.json();
}
async function wait(run: Run): Promise<Run> {
  for (let i = 0; i < 1800; i++) {
    const current = await call<Run>(config.dataDir, 'run', {run: run.id});
    if (finishedStates.has(current.state) && !current.holdsSlot) return current;
    await sleep(100);
  }
  await call(config.dataDir, 'cancel', {run: run.id}); throw new Error('Task timeout');
}
async function published(run: Run, pattern: RegExp): Promise<any[]> {
  for (let i = 0; i < 30; i++) {
    const messages = await discord(`/channels/${channel}/messages?limit=100`);
    const matches = messages.filter((m: any) => m.content.includes(` · #${run.number}]`) || m.content.includes(` · #${run.number} · `));
    if (matches.length && pattern.test(matches.map((m: any) => m.content).join('\n'))) return matches;
    await sleep(1000);
  }
  throw new Error(`Task #${run.number} was not published as expected`);
}
const guild = (await discord(`/channels/${channel}`)).guild_id;
assert(config.discord.guildIds.includes(guild), 'Test channel must be in an allowed server');
await call(config.dataDir, 'bind', {channel, guild, host: config.deviceName, path: realpathSync(directory)});
const registered = await discord(`/applications/${config.discord.applicationId}/guilds/${guild}/commands`);
assert(registered.some((c: any) => c.name === 'switch' && !(c.options?.length))); console.log('PASS slash registration');
const shell = await call<Run>(config.dataDir, 'sh', {channel, command: 'printf "CodeOrbit Discord test: first\\n"; sleep 3; printf "second\\n"'});
const first = await published(shell, /first/); const shellResult = await wait(shell); assert.equal(shellResult.exitCode, 0);
const final = await published(shell, /second/); assert.equal(first[0].id, final[0].id); console.log('PASS shell streaming edits');
const long = await call<Run>(config.dataDir, 'sh', {channel, command: "node -e 'process.stdout.write(\"中文😀\".repeat(4000))'"});
assert.equal((await wait(long)).state, 'succeeded'); const chunks = await published(long, /完整文本见附件/);
assert(chunks.some((m: any) => m.attachments.length)); assert(chunks.every((m: any) => m.content.length <= 2000));
await call(config.dataDir, 'withdraw', {run: long.id});
for (let i = 0; i < 30; i++) { if (!(await discord(`/channels/${channel}/messages/${chunks[0].id}`))) break; await sleep(500); }
assert.equal(await discord(`/channels/${channel}/messages/${chunks[0].id}`), undefined); console.log('PASS long output attachment and withdrawal');
const cancel = await call<Run>(config.dataDir, 'sh', {channel, command: 'sleep 60'});
await published(cancel, /正在运行/); await call(config.dataDir, 'cancel', {run: cancel.id}); assert.equal((await wait(cancel)).state, 'cancelled'); await published(cancel, /已取消/); console.log('PASS cancellation');
const suffix = id().slice(0, 5);
const a = await call<Agent>(config.dataDir, 'agent.start', {channel, backend: 'codex', name: '实现-' + suffix});
const b = await call<Agent>(config.dataDir, 'agent.start', {channel, backend: 'codex', name: '测试-' + suffix});
const send = (text: string) => call<Run>(config.dataDir, 'send', {channel, text});
const ar = await wait(await send(`${a.name}> Do not use tools. Remember CODEORBIT_ALPHA. Reply only CODEORBIT_ALPHA.`));
assert.equal(ar.state, 'succeeded'); assert.equal(ar.agentId, a.id); await published(ar, /CODEORBIT_ALPHA/);
const br = await wait(await send('Do not use tools. Remember CODEORBIT_BETA. Reply only CODEORBIT_BETA.'));
assert.equal(br.state, 'succeeded'); assert.equal(br.agentId, b.id); assert.notEqual(ar.nativeSessionId, br.nativeSessionId); await published(br, /CODEORBIT_BETA/);
await call(config.dataDir, 'switch', {channel, agent: a.name});
const resumed = await wait(await send('Do not use tools. Reply only with the marker from our previous message.'));
assert.equal(resumed.nativeSessionId, ar.nativeSessionId); assert.match(resumed.output, /CODEORBIT_ALPHA/); await published(resumed, /CODEORBIT_ALPHA/);
const history = await call<SessionPage>(config.dataDir, 'sessions', {backend: 'codex', path: directory});
assert(history.sessions.some(s => s.id === ar.nativeSessionId)); assert(history.sessions.some(s => s.id === br.nativeSessionId));
console.log(JSON.stringify({passed: true,channel,directory,agents: [a.name,b.name],checks: ['slash registration','shell output/edit','attachment','withdraw','cancel','two Codex instances','prefix/default/switch','native history/resume']}));
