import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';

test('schema upgrade preserves existing projects and persists new interaction history', t => {
  const root = mkdtempSync(join(tmpdir(), 'co-store-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const path = join(root, 'state.sqlite');
  const project = {id: 'existing-project', path: '/project', displayPath: '/project', concurrency: 'serial' as const, limit: 1};
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT INTO metadata VALUES ('schema', 1); CREATE TABLE projects (id TEXT PRIMARY KEY, data TEXT NOT NULL);");
  old.exec("CREATE UNIQUE INDEX project_path ON projects(json_extract(data, '$.path'));");
  old.prepare('INSERT INTO projects VALUES (?, ?)').run(project.id, JSON.stringify(project));
  old.close();
  const upgraded = new Store(path);
  assert.deepEqual(upgraded.get('projects', project.id), project);
  upgraded.put('projects', {...project, id: 'studio-project', hostId: 'studio'});
  assert.throws(() => upgraded.put('projects', {...project, id: 'duplicate-local'}), /UNIQUE/);
  upgraded.put('interactions', {id: 'retry', channelId: 'channel', userId: 'owner', action: 'resume:agent', input: '{}', state: 'succeeded', response: '已恢复', messageId: 'card', createdAt: 1, finishedAt: 2});
  upgraded.close();
  const reopened = new Store(path);
  try { assert.deepEqual(reopened.get('projects', project.id), project); assert.equal(reopened.get('interactions', 'retry')!.response, '已恢复'); }
  finally { reopened.close(); }
});
