import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { call } from '../src/api.js';
import type { Run } from '../src/core/types.js';
import { until } from './helpers.js';

test('deferred restart waits for active work and preserves its completed result', {timeout: 30000}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'co-restart-'))); const project = join(root, 'project'); mkdirSync(project);
  const execute = promisify(execFile);
  t.after(async () => { try { await call(root, 'shutdown'); await until(() => !existsSync(join(root, 'service.lock'))); } catch {} rmSync(root, {recursive: true, force: true}); });
  await execute(process.execPath, [resolve('dist/cli/index.js'), '--data-dir', root, 'start', '--local', '--daemon']);
  const firstPid = JSON.parse(readFileSync(join(root, 'service.lock'), 'utf8')).pid;
  const run = await call<Run>(root, 'sh', {path: project, command: 'sleep 2; printf finished'});
  await until(async () => (await call<Run>(root, 'run', {run: run.id})).state === 'running');
  await execute(process.execPath, [resolve('scripts/restart-when-idle.mjs'), '--data-dir', root, '--local', '--refresh-run', run.id]);
  const status = JSON.parse(readFileSync(join(root, 'restart-status.json'), 'utf8'));
  assert.equal(status.state, 'complete'); assert.notEqual(status.pid, firstPid);
  assert.equal(status.refreshedRunId, run.id);
  const completed = await call<Run>(root, 'run', {run: run.id}); assert.equal(completed.state, 'succeeded'); assert.equal(completed.output, 'finished');
});
