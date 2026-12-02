import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConfig } from '../dist/config/index.js';
import { call } from '../dist/api.js';
import { readService } from '../dist/service/manager.js';

const option = name => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const configFile = option('--config');
const config = loadConfig(configFile, option('--data-dir'));
const local = process.argv.includes('--local');
const refreshRun = option('--refresh-run');
const lockPath = join(config.dataDir, 'service.lock');
const statusPath = join(config.dataDir, 'restart-status.json');
const expected = JSON.parse(readFileSync(lockPath, 'utf8'));
const readLock = () => existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : undefined;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function status(state, extra = {}) {
  const record = {state, previousPid: expected.pid, time: new Date().toISOString(), ...extra};
  writeFileSync(statusPath, JSON.stringify(record) + '\n', {mode: 0o600}); console.log(JSON.stringify(record));
}
status('waiting');
try {
  const deadline = Date.now() + 30 * 60 * 1000;
  for (;;) {
    const current = readLock();
    if (!current || current.pid !== expected.pid || current.identity !== expected.identity) { status('superseded'); process.exit(0); }
    const db = new DatabaseSync(join(config.dataDir, 'state.sqlite'), {readOnly: true});
    let busy;
    try {
      const records = table => db.prepare(`SELECT data FROM ${table}`).all().map(row => JSON.parse(row.data));
      busy = records('runs').some(r => r.holdsSlot || r.state === 'queued')
        || records('agents').some(a => ['preparing', 'resuming'].includes(a.state))
        || (!local && config.discord.enabled && records('outbox').some(o => o.state !== 'sent' || o.revision !== o.sentRevision));
    } finally { db.close(); }
    if (!busy) break;
    if (Date.now() > deadline) throw new Error('Service did not become idle within 30 minutes; no restart performed');
    await sleep(500);
  }
  status('restarting');
  const args = [fileURLToPath(new URL('../dist/cli/index.js', import.meta.url)), '--data-dir', config.dataDir];
  if (configFile) args.push('--config', configFile);
  if (readService(config.dataDir)) {
    // Releasing the application lock can precede the old process exiting.
    // Let the manager stop/unload it before starting the registered service.
    args.push('service', 'restart');
  } else {
    await call(config.dataDir, 'shutdown');
    for (let i = 0; existsSync(lockPath) && i < 300; i++) await sleep(100);
    if (existsSync(lockPath)) throw new Error('Old service has not stopped; refusing to launch another');
    args.push('start', '--daemon'); if (local) args.push('--local');
  }
  await promisify(execFile)(process.execPath, args, {timeout: 90000});
  await call(config.dataDir, 'status');
  if (refreshRun) {
    // Redisplay saved output with the new formatter; never execute the input again.
    await call(config.dataDir, 'retry-delivery', {run: refreshRun});
    if (!local && config.discord.enabled) {
      const deliveryDeadline = Date.now() + 90000;
      for (;;) {
        const db = new DatabaseSync(join(config.dataDir, 'state.sqlite'), {readOnly: true});
        let box;
        try { const row = db.prepare('SELECT data FROM outbox WHERE id = ?').get(refreshRun); box = row && JSON.parse(row.data); }
        finally { db.close(); }
        if (!box || box.state === 'sent' && box.revision === box.sentRevision) break;
        if (Date.now() > deliveryDeadline) throw new Error('New service started, but refreshed message delivery is still pending');
        await sleep(500);
      }
    }
  }
  status('complete', {pid: readLock()?.pid, ...(refreshRun ? {refreshedRunId: refreshRun} : {})});
} catch (error) { status('failed', {error: error.message}); process.exitCode = 1; }
