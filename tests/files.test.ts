import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync, symlinkSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixture, fakeCodex, until } from './helpers.js';
import { assembleFile, extractFileRequests, maxFileBytes, readFileChunk, snapshotFile, snapshotPath } from '../src/core/files.js';
import { id } from '../src/core/util.js';

test('file directives are explicit, support Unicode/spaces, deduplicate, and leave nested examples and ordinary links alone', () => {
  const block = (path: string) => '```codeorbit-file\n' + JSON.stringify({path}) + '\n```';
  const text = `结果\n${block('报告 文件.md')}\n${block('报告 文件.md')}\n[other](other.md)\n\`\`\`\`markdown\n${block('example.md')}\n\`\`\`\``;
  const result = extractFileRequests(text);
  assert.deepEqual(result.paths, ['报告 文件.md']); assert.deepEqual(result.errors, []);
  assert(result.text.includes('[other](other.md)')); assert(result.text.includes(block('example.md'))); assert(!result.text.includes('报告 文件.md'));
  assert(extractFileRequests('```codeorbit-file\nwrong\n```').errors.length);
  assert(extractFileRequests('```codeorbit-file\n{"path":"a"}').errors.length);
  const many = extractFileRequests(Array.from({length: 8}, (_, n) => block(`f${n}`)).join('\n'));
  assert.equal(many.paths.length, 5); assert.equal(many.errors.length, 1);
});

test('snapshot preserves binary bytes after source removal and validates bounded chunks and hashes', async t => {
  const f = fixture(); t.after(() => f.close()); const path = join(f.path, '中文 文件.bin');
  const data = Buffer.alloc(600000); for (let i = 0; i < data.length; i++) data[i] = i % 256;
  writeFileSync(path, data); const file = await snapshotFile(f.root, f.path, '中文 文件.bin', true); rmSync(path);
  assert.equal(file.name, '中文 文件.bin'); assert.equal(file.size, data.length);
  const received = await assembleFile(file, offset => readFileChunk(f.root, file, offset)); assert.deepEqual(received, data);
  await assert.rejects(readFileChunk(f.root, file, -1), /分块位置/);
  await assert.rejects(assembleFile(file, async () => 'AA=='), /分块大小/);
  writeFileSync(snapshotPath(f.root, file.id), Buffer.alloc(data.length));
  await assert.rejects(assembleFile(file, offset => readFileChunk(f.root, file, offset)), /校验失败/);
  writeFileSync(path, ''); const empty = await snapshotFile(f.root, f.path, path, false); assert.equal((await assembleFile(empty, offset => readFileChunk(f.root, empty, offset))).length, 0);
});

test('automatic files cannot escape the project or disclose credential paths; explicit user paths can select outside files', async t => {
  const f = fixture(); t.after(() => f.close()); const outside = join(f.other, 'outside.txt'); writeFileSync(outside, 'external');
  symlinkSync(outside, join(f.path, 'link.txt')); writeFileSync(join(f.path, '.env'), 'TEST_NOT_A_REAL_SECRET');
  await assert.rejects(snapshotFile(f.root, f.path, outside, true), /自动附件必须/);
  await assert.rejects(snapshotFile(f.root, f.path, 'link.txt', true), /自动附件必须/);
  await assert.rejects(snapshotFile(f.root, f.path, '.env', true), /自动附件必须/);
  const selected = await snapshotFile(f.root, f.path, outside, false); assert.equal(selected.size, 8);
  await assert.rejects(snapshotFile(f.root, f.path, f.path, false), /普通文件/);
  await assert.rejects(snapshotFile(f.root, f.path, 'missing', false), /ENOENT/);
  const large = join(f.path, 'large'); writeFileSync(large, ''); truncateSync(large, maxFileBytes + 1);
  await assert.rejects(snapshotFile(f.root, f.path, large, false), /10 MiB/);
  const fifo = join(f.path, 'pipe'); execFileSync('mkfifo', [fifo]);
  await assert.rejects(snapshotFile(f.root, f.path, fifo, false), /普通文件/);
});

test('manual file jobs use a snapshotted binding, are deduplicated and return useful failures', async t => {
  const f = fixture(true); t.after(() => f.close()); await f.service.bind('c', 'g', f.path);
  const path = join(f.path, 'manual.txt'); writeFileSync(path, 'MANUAL');
  const input = {channelId: 'c', userId: 'u', sourceId: 'manual', path: 'manual.txt'};
  const run = f.service.sendFile(input); assert.equal(f.service.sendFile(input).id, run.id);
  await f.service.bind('c', 'g', f.other); await f.service.start();
  await until(() => f.service.getRun(run.id).state === 'succeeded' && !f.service.getRun(run.id).holdsSlot);
  const saved = f.service.getRun(run.id); assert.equal(saved.cwd, f.path); assert.equal(saved.files?.length, 1);
  assert.equal((await f.service.fileData(run.id, saved.files![0]!.id)).toString(), 'MANUAL');
  const missing = f.service.sendFile({...input, sourceId: 'missing', path: 'absent'});
  await until(() => f.service.getRun(missing.id).state === 'failed' && !f.service.getRun(missing.id).holdsSlot);
  assert.match(f.service.getRun(missing.id).error!, /ENOENT/);
});

test('agent worker captures only requested successful outputs and persists file metadata independently of source files', async t => {
  const f = fixture(true); t.after(() => f.close());
  const requests = join(f.root, 'native.json'); f.config.codex = {command: process.execPath, args: [fakeCodex, requests], config: {}};
  f.adapter.create = async () => undefined as any;
  await f.service.bind('c', 'g', f.path); await f.service.startAgent('c', 'codex');
  writeFileSync(join(f.path, 'deliver.txt'), 'AGENT_FILE');
  const run = f.service.send({channelId: 'c', sourceId: id(), userId: 'u', text: 'file:deliver.txt'});
  await f.service.start(); await until(() => f.service.getRun(run.id).state === 'succeeded' && !f.service.getRun(run.id).holdsSlot);
  const saved = f.service.getRun(run.id); assert.equal(saved.files?.length, 1); assert.equal(saved.output, 'Ready'); assert.deepEqual(saved.fileErrors, []);
  rmSync(join(f.path, 'deliver.txt')); assert.equal((await f.service.fileData(run.id, saved.files![0]!.id)).toString(), 'AGENT_FILE');
  const rpc = readFileSync(requests + '.requests.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert(rpc.find(m => m.method === 'turn/start').params.input[1].text.includes('codeorbit-file'));
  const bad = f.service.send({channelId: 'c', sourceId: id(), userId: 'u', text: 'file:missing.txt'});
  await until(() => f.service.getRun(bad.id).state === 'succeeded' && !f.service.getRun(bad.id).holdsSlot);
  assert.equal(f.service.getRun(bad.id).files?.length, 0); assert.match(f.service.getRun(bad.id).fileErrors![0]!, /missing.txt/);
});
