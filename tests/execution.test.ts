import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, until } from './helpers.js';

test('real worker executes shell pipes/redirection in cwd, strips Discord secrets and records nonzero exit', async t => {
  const f = fixture(true); t.after(() => f.close());
  const run = await f.service.shell({sourceId: 'real', userId: 'local', path: f.path, command: 'pwd; printf "中文输出\\n" | cat > result.txt; cat result.txt; printf "stderr output\\n" >&2; test -z "$DISCORD_BOT_TOKEN" || exit 99; exit 7'});
  await f.service.start(); await until(() => !f.service.getRun(run.id).holdsSlot && f.service.getRun(run.id).state !== 'queued', 15000);
  const result = f.service.getRun(run.id); assert.equal(result.state, 'failed'); assert.equal(result.exitCode, 7);
  assert.match(result.output, /中文输出/); assert.match(result.output, /stderr output/); assert(result.output.includes(f.path));
  assert.equal(readFileSync(join(f.path, 'result.txt'), 'utf8'), '中文输出\n');
  assert.equal(JSON.parse(readFileSync(join(f.root, 'runs', run.id, 'result.json'), 'utf8')).exitCode, 7);
});

test('real worker cancellation stops its descendants and runs the next queued command', async t => {
  const f = fixture(true); t.after(() => f.close());
  const first = await f.service.shell({sourceId: 'first', userId: 'local', path: f.path, command: 'sleep 60 & wait'});
  const next = await f.service.shell({sourceId: 'next', userId: 'local', path: f.path, command: 'printf next'});
  await f.service.start(); await until(() => f.service.getRun(first.id).state === 'running', 15000);
  assert.equal(f.service.getRun(next.id).state, 'queued'); f.service.cancel({runId: first.id});
  await until(() => f.service.getRun(next.id).state === 'succeeded' && !f.service.getRun(next.id).holdsSlot, 15000);
  assert.equal(f.service.getRun(first.id).state, 'cancelled'); assert.equal(f.service.getRun(next.id).output, 'next');
});
