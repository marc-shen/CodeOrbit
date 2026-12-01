import { readFileSync, existsSync, mkdirSync, chmodSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import dotenv from 'dotenv';
import type { Backend } from '../core/types.js';

const schema = z.object({
  role: z.enum(['gateway', 'worker']).default('gateway'),
  deviceName: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/).refine(value => value !== 'local', '设备名不能为 local').optional(),
  dataDir: z.string(),
  discord: z.object({ enabled: z.boolean(), token: z.string().optional(), applicationId: z.string().optional(), guildIds: z.array(z.string()), allowedUserIds: z.array(z.string()) }),
  maxConcurrentRuns: z.number().int().min(1).max(64),
  parallelLimit: z.number().int().min(1).max(64),
  shell: z.string().min(1),
  cancelGraceMs: z.number().int().min(100).max(120000),
  maxOutputChars: z.number().int().min(1000),
  maxLogBytes: z.number().int().min(1024 * 1024),
  logRetentionDays: z.number().int().min(1),
  codex: z.object({ command: z.string(), args: z.array(z.string()), config: z.record(z.string(), z.unknown()) }),
  opencode: z.object({ command: z.string(), args: z.array(z.string()), url: z.string().url().optional(), username: z.string().optional(), password: z.string().optional() }),
  claude: z.object({ command: z.string(), model: z.string().optional(), permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'dontAsk']) }),
});
export type Config = z.infer<typeof schema>;
export type WorkerConfig = Pick<Config, 'codex' | 'opencode' | 'claude' | 'shell' | 'cancelGraceMs' | 'maxLogBytes'>;

export function expandPath(path: string): string {
  if (path === '~') return homedir();
  return resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
}

export function configFilePath(file?: string, dataDir?: string): string {
  const directory = expandPath(dataDir ?? process.env.CODEORBIT_HOME ?? join(homedir(), '.codeorbit'));
  return expandPath(file ?? process.env.CODEORBIT_CONFIG ?? join(directory, 'config.json'));
}

export function loadConfig(file?: string, dataDir?: string, envFile?: string): Config {
  const environment = envFile ?? process.env.CODEORBIT_ENV_FILE;
  const loaded = dotenv.config({ quiet: true, ...(environment ? {path: expandPath(environment)} : {}) });
  if (environment && loaded.error) throw new Error(`无法读取环境文件 ${expandPath(environment)}。`, {cause: loaded.error});
  const directory = expandPath(dataDir ?? process.env.CODEORBIT_HOME ?? join(homedir(), '.codeorbit'));
  const configPath = configFilePath(file, dataDir);
  const raw = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown> : {};
  const section = (key: string): Record<string, unknown> => (raw[key] ?? {}) as Record<string, unknown>;
  const split = (value?: string): string[] => value?.split(',').map(s => s.trim()).filter(Boolean) ?? [];
  const token = process.env.DISCORD_BOT_TOKEN ?? process.env.DISCORD_TOKEN ?? section('discord').token;
  return schema.parse({
    maxConcurrentRuns: 4, parallelLimit: 2, shell: process.env.SHELL ?? '/bin/sh', cancelGraceMs: 5000, maxOutputChars: 200000, maxLogBytes: 16 * 1024 * 1024, logRetentionDays: 14,
    ...raw,
    ...(process.env.CODEORBIT_DEVICE_NAME ? {deviceName: process.env.CODEORBIT_DEVICE_NAME} : {}),
    discord: { enabled: Boolean(token), guildIds: [], allowedUserIds: [], ...section('discord'), ...(token ? {token} : {}),
      ...(process.env.DISCORD_APPLICATION_ID ? {applicationId: process.env.DISCORD_APPLICATION_ID} : {}),
      ...(process.env.DISCORD_GUILD_IDS ? {guildIds: split(process.env.DISCORD_GUILD_IDS)} : {}),
      ...(process.env.DISCORD_ALLOWED_USER_IDS ? {allowedUserIds: split(process.env.DISCORD_ALLOWED_USER_IDS)} : {}) },
    codex: { command: 'codex', args: [], config: {}, ...section('codex') },
    opencode: { command: 'opencode', args: [], ...section('opencode') },
    claude: { command: 'claude', permissionMode: 'default', ...section('claude') },
    dataDir: dataDir ? directory : expandPath(typeof raw.dataDir === 'string' ? raw.dataDir : directory),
  });
}

export function prepareDirectory(config: Config): void {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  chmodSync(config.dataDir, 0o700);
}

export function workerConfig(config: Config): WorkerConfig {
  return { codex: config.codex, opencode: config.opencode, claude: config.claude, shell: config.shell, cancelGraceMs: config.cancelGraceMs, maxLogBytes: config.maxLogBytes };
}

export function childEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DISCORD_') && !key.startsWith('CODEORBIT_')));
}

export function storageIdentity(backend: Backend, config: Config): string {
  const paths: Record<Backend, string> = {
    codex: process.env.CODEX_HOME ?? join(homedir(), '.codex'),
    claude: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
    opencode: process.env.OPENCODE_DB ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local/share'), 'opencode'),
  };
  const path = expandPath(paths[backend]);
  const location = backend === 'opencode' && config.opencode.url ? new URL(config.opencode.url).href.replace(/\/$/, '') : existsSync(path) ? realpathSync(path) : path;
  return createHash('sha256').update(location).digest('hex');
}
