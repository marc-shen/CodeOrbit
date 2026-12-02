import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixture } from './helpers.js';
import { makeService, renderService, ServiceManager, serviceRecordPath, serviceId } from '../src/service/manager.js';

test('service definitions preserve literal paths, use the right manager and never serialize credentials', async t => {
  const f = fixture(); t.after(() => f.close());
  const env = join(f.root, 'private.env'); writeFileSync(env, 'DISCORD_BOT_TOKEN=FIXTURE_NOT_A_REAL_TOKEN\n');
  const spec = makeService(f.config, {platform: 'darwin', home: f.root, envFile: env, local: true});
  spec.cwd = join(f.root, 'space & quote " % $literal');
  const plist = renderService(spec), plistPath = join(f.root, 'test.plist'); writeFileSync(plistPath, plist);
  if (process.platform === 'darwin') {
    execFileSync('plutil', ['-lint', plistPath]);
    const parsed = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', plistPath], {encoding: 'utf8'}));
    assert.equal(parsed.WorkingDirectory, spec.cwd); assert(parsed.ProgramArguments.includes(env));
    assert.deepEqual(parsed.KeepAlive, {SuccessfulExit: false});
    assert.deepEqual(Object.keys(parsed.EnvironmentVariables).sort(), ['CODEORBIT_MANAGED_SERVICE', 'PATH']);
  }
  const unit = renderService({...spec, platform: 'linux'});
  assert(unit.includes('%%')); assert(unit.includes('Restart=on-failure')); assert(unit.includes('KillMode=mixed')); assert(unit.includes('WantedBy=default.target'));
  for (const value of [plist, unit, JSON.stringify(spec)]) assert(!value.includes('FIXTURE_NOT_A_REAL_TOKEN'));
  assert.throws(() => renderService({...spec, cwd: '/tmp/bad\nInjected=1'}));
  assert.notEqual(serviceId('/tmp/one'), serviceId('/tmp/two'));
});

test('installation rejects missing managers and foreign files, rolls back errors and writes private metadata', async t => {
  const f = fixture(); t.after(() => f.close());
  const spec = makeService(f.config, {platform: 'linux', home: f.root, local: true});
  const commands: string[][] = [];
  const manager = new ServiceManager(async (cmd, args) => {commands.push([cmd, ...args]); return {stdout: '', stderr: ''};});
  await manager.install(spec);
  assert.equal(statSync(spec.file).mode & 0o777, 0o600); assert.equal(statSync(serviceRecordPath(f.root)).mode & 0o777, 0o600);
  assert(commands.some(c => c.join(' ').includes('--user enable'))); assert(!commands.some(c => c.includes('start')));
  const g = fixture(); t.after(() => g.close()); const missing = makeService(g.config, {platform: 'linux', home: g.root, local: true});
  await assert.rejects(new ServiceManager(async () => {throw new Error('no bus');}).install(missing), /systemd/);
  assert(!existsSync(missing.file));
  const fail = new ServiceManager(async (_cmd, args) => {if(args.includes('enable'))throw new Error('enable failed');return {stdout:'',stderr:''};});
  await assert.rejects(fail.install(missing), /enable failed/); assert(!existsSync(missing.file)); assert(!existsSync(serviceRecordPath(g.root)));
  writeFileSync(missing.file, 'DO NOT REPLACE'); await assert.rejects(manager.install(missing), /拒绝覆盖/); assert.equal(readFileSync(missing.file, 'utf8'), 'DO NOT REPLACE');
});

test('a service cannot silently lose a Token that only exists in its installing terminal', async t => {
  const f = fixture(); t.after(() => f.close()); f.config.discord.enabled = true; f.config.discord.token = 'FIXTURE_ONLY_IN_MEMORY';
  const env = join(f.root, 'empty.env'); writeFileSync(env, '');
  assert.throws(() => makeService(f.config, {envFile: env}), /临时 Token/);
  assert.doesNotThrow(() => makeService(f.config, {envFile: env, local: true}));
});

test('macOS stop waits for delayed launchd removal even after the application lock is gone', async t => {
  const f = fixture(); t.after(() => f.close());
  const spec = makeService(f.config, {platform: 'darwin', home: f.root, local: true});
  let unloading = false, remaining = 3;
  const manager = new ServiceManager(async (_command, args) => {
    if (args[0] === 'bootout') unloading = true;
    if (args[0] === 'print' && args[1]?.endsWith('/' + spec.id) && unloading && remaining-- === 0) throw new Error('job removed');
    return {stdout: '', stderr: ''};
  });
  await manager.stop(spec);
  assert(unloading); assert.equal(remaining, -1, 'stop must wait for the registration to disappear before allowing start');
});

test('long Unicode state paths keep IPC reachable through a private short socket', async t => {
  const {mkdirSync, symlinkSync} = await import('node:fs');
  const {dirname} = await import('node:path');
  const {socketPath} = await import('../src/core/socket.js');
  const {listen, call} = await import('../src/api.js');
  const f = fixture();
  const long = join(f.root, '目录 with space '.repeat(10)); mkdirSync(long); f.config.dataDir = long;
  const server = await listen(f.service, () => {});
  t.after(async () => {await new Promise<void>(resolve => server.close(() => resolve())); await f.close();});
  const path = socketPath(long); assert(Buffer.byteLength(path) <= 100);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700); assert.equal(statSync(path).mode & 0o777, 0o600);
  const alias = join(f.root, 'alias'); symlinkSync(long, alias); assert.equal(socketPath(alias), path);
  assert((await call<any>(alias, 'status')).hosts.length > 0);
});
