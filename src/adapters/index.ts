import type { Adapter, Backend } from '../core/types.js';
import type { WorkerConfig } from '../config/index.js';
import { CodexAdapter } from './codex.js';
import { OpenCodeAdapter } from './opencode.js';
import { ClaudeAdapter } from './claude.js';

export function createAdapter(backend: Backend, config: WorkerConfig): Adapter {
  switch (backend) {
    case 'codex': return new CodexAdapter(config.codex);
    case 'opencode': return new OpenCodeAdapter(config.opencode);
    case 'claude': return new ClaudeAdapter(config.claude);
  }
}
