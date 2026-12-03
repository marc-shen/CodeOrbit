import { DatabaseSync } from 'node:sqlite';
import type { Tables } from '../core/types.js';

const tables: (keyof Tables)[] = ['hosts', 'projects', 'bindings', 'agents', 'runs', 'runtimes', 'messages', 'permissions', 'outbox', 'operations', 'selections', 'receipts', 'interactions', 'tasks', 'occurrences'];

export class Store {
  private database: DatabaseSync;
  private transactionDepth = 0;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    this.database.exec('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL);');
    const version = this.database.prepare("SELECT value FROM metadata WHERE key = 'schema'").get() as {value: number} | undefined;
    if (version && version.value > 4) throw new Error('数据库版本高于当前程序，请升级 CodeOrbit。');
    for (const table of tables) {
      this.database.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)));`);
    }
    this.database.exec(`
      DROP INDEX IF EXISTS project_path;
      CREATE UNIQUE INDEX IF NOT EXISTS project_host_path ON projects(COALESCE(json_extract(data, '$.hostId'), 'local'), json_extract(data, '$.path'));
      CREATE UNIQUE INDEX IF NOT EXISTS host_worker ON hosts(json_extract(data, '$.workerId'));
      CREATE UNIQUE INDEX IF NOT EXISTS current_binding ON bindings(json_extract(data, '$.channelId')) WHERE json_extract(data, '$.active') = 1;
      CREATE UNIQUE INDEX IF NOT EXISTS agent_name ON agents(json_extract(data, '$.channelId'), json_extract(data, '$.name'));
      CREATE UNIQUE INDEX IF NOT EXISTS native_owner ON agents(json_extract(data, '$.backend'), json_extract(data, '$.storageIdentity'), json_extract(data, '$.nativeSessionId')) WHERE json_extract(data, '$.state') != 'failed';
      CREATE UNIQUE INDEX IF NOT EXISTS run_source ON runs(json_extract(data, '$.sourceId'));
      CREATE UNIQUE INDEX IF NOT EXISTS task_source ON tasks(json_extract(data, '$.sourceId'));
      INSERT INTO metadata(key, value) VALUES ('schema', 4) ON CONFLICT(key) DO UPDATE SET value=4;
    `);
  }

  get<K extends keyof Tables>(table: K, id: string): Tables[K] | undefined {
    const row = this.database.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id) as {data: string} | undefined;
    return row ? JSON.parse(row.data) as Tables[K] : undefined;
  }

  all<K extends keyof Tables>(table: K): Tables[K][] {
    return (this.database.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all() as {data: string}[]).map(row => JSON.parse(row.data) as Tables[K]);
  }

  put<K extends keyof Tables>(table: K, record: Tables[K]): Tables[K] {
    this.database.prepare(`INSERT INTO ${table}(id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(record.id, JSON.stringify(record));
    return record;
  }

  delete<K extends keyof Tables>(table: K, id: string): void {
    this.database.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  }

  next(key: string): number {
    const row = this.database.prepare('INSERT INTO metadata(key, value) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET value=value+1 RETURNING value').get(key) as {value: number};
    return row.value;
  }

  atLeast(key: string, value: number): void {
    this.database.prepare('INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=MAX(value, excluded.value)').run(key, value);
  }

  transaction<T>(action: () => T): T {
    if (this.transactionDepth) return action();
    this.database.exec('BEGIN IMMEDIATE');
    this.transactionDepth++;
    try {
      const result = action();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  close(): void { this.database.close(); }
}
