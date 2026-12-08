import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Service } from '../core/service.js';
import { finishedStates, type Run, type RunContext } from '../core/types.js';

function token(dataDir: string, runId: string): string {
  const path = join(dataDir, 'task-capability.key');
  try { writeFileSync(path, randomBytes(32), {flag: 'wx', mode: 0o600}); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  return createHmac('sha256', readFileSync(path)).update(runId).digest('hex');
}

export function taskBridge(dataDir: string, run: Run): RunContext['taskBridge'] {
  if (run.kind !== 'agent' || run.taskId || !run.channelId || !run.agentId || !run.permissionMode || run.permissionMode === 'read-only') return undefined;
  return {dataDir, runId: run.id, token: token(dataDir, run.id), script: fileURLToPath(new URL('./mcp.js', import.meta.url))};
}

export function authorizeTaskTool(service: Service, runId: string, supplied: string): Run {
  const expected = Buffer.from(token(service.config.dataDir, runId));
  const actual = Buffer.from(supplied);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('后台任务工具凭据无效。');
  const run = service.getRun(runId);
  if (!run.holdsSlot || finishedStates.has(run.state) || run.state === 'cancelling' || !taskBridge(service.config.dataDir, run)) throw new Error('后台任务工具仅在父会话执行期间有效。');
  if (service.binding(run.channelId!).id !== run.bindingId) throw new Error('父会话绑定已失效。');
  if (run.userId !== 'local' && !service.config.discord.allowedUserIds.includes(run.userId)) throw new Error('父会话用户不再有权限。');
  return run;
}
