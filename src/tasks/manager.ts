import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';
import type { Service } from '../core/service.js';
import { finishedStates, type BackgroundTask, type TaskOccurrence } from '../core/types.js';
import { permissionModeSchema } from '../core/permissions.js';
import { id } from '../core/util.js';

const fields = {
  name: z.string().trim().min(1).max(80), prompt: z.string().trim().min(1).max(32000),
  cron: z.string().trim().refine(v => v.split(/\s+/).length === 5, '使用五字段 cron（最小一分钟）。').optional(),
  timezone: z.string().default('Asia/Shanghai'), leadMinutes: z.number().int().min(0).max(180).default(0),
  timeoutMinutes: z.number().int().min(1).max(240).default(60), retries: z.number().int().min(0).max(2).default(0),
  permission: permissionModeSchema.optional(),
  presentation: z.literal('report').optional(),
  forum: z.object({channelId: z.string().min(1), titleTemplate: z.string().trim().min(1).max(80).default('{date} · 每日导读'),
    archiveAfterDays: z.number().int().min(1).max(365).default(7)}).strict().nullable().optional(),
};
export const taskSchema = z.object(fields).strict();
const editSchema = taskSchema.partial();
const terminal = new Set<TaskOccurrence['state']>(['succeeded', 'failed', 'cancelled', 'skipped']);

export function cronTime(cron: string, timezone: string, now: number, direction: 'next' | 'prev' = 'next'): number {
  new Intl.DateTimeFormat('en', {timeZone: timezone}).format(now);
  return CronExpressionParser.parse(cron, {tz: timezone, currentDate: new Date(now), hashSeed: 'codeorbit'})[direction]().getTime();
}

export class TaskManager {
  constructor(private service: Service) {}
  private get store() { return this.service.store; }
  private forum(channelId: string, options: z.infer<typeof taskSchema>['forum']): BackgroundTask['forum'] {
    if (!options) return undefined;
    const source = this.service.binding(channelId), target = this.service.binding(options.channelId);
    if (source.guildId !== target.guildId || source.projectId !== target.projectId) throw new Error('论坛必须绑定到同一服务器、同一项目。');
    return {...options, bindingId: target.id};
  }

  list(channelId: string): BackgroundTask[] { return this.store.all('tasks').filter(t => t.channelId === channelId && t.state !== 'deleted'); }
  get(taskId: string, channelId: string): BackgroundTask {
    const task = this.store.get('tasks', taskId);
    if (!task || task.channelId !== channelId) throw new Error('找不到当前频道的后台任务。');
    return task;
  }
  status(taskId: string, channelId: string) {
    const task = this.get(taskId, channelId);
    return {task, occurrences: this.store.all('occurrences').filter(o => o.taskId === taskId).slice(-20).map(o => ({...o,
      runs: o.attempts.map(runId => { const r = this.store.get('runs', runId); const box = this.store.get('outbox', runId); return r ? {id: r.id, number: r.number, state: r.state, error: r.error, publishAt: r.publishAt, delivery: box?.state, forumThreadId: box?.threadId, archiveAt: box?.archiveAt, archivedAt: box?.archivedAt, archiveError: box?.archiveError} : {id: runId}; })}))};
  }

  create(channelId: string, userId: string, sourceId: string, raw: unknown, parentRunId?: string, now = Date.now()): BackgroundTask {
    const previous = this.store.all('tasks').find(t => t.sourceId === sourceId);
    if (previous) { if (previous.channelId !== channelId) throw new Error('请求 ID 已被其他频道使用。'); return previous; }
    const options = taskSchema.parse(raw);
    const binding = this.service.binding(channelId);
    const parentRun = parentRunId ? this.service.getRun(parentRunId, channelId) : undefined;
    const agent = parentRun?.agentId ? this.store.get('agents', parentRun.agentId)! : this.service.targetAgent(channelId);
    if (agent.backend !== 'codex') throw new Error('后台任务首版支持 Codex，请先选择 Codex 实例。');
    const permissionMode = options.permission ?? agent.permissionMode ?? 'read-only';
    if (options.cron && permissionMode === 'approval') throw new Error('定时任务不能等待人工审批，请使用 unattended 或 read-only 实例。');
    new Intl.DateTimeFormat('en', {timeZone: options.timezone}).format(now);
    const task: BackgroundTask = {id: id(), sourceId, name: options.name, prompt: options.prompt, userId, channelId,
      bindingId: binding.id, projectId: binding.projectId, parentAgentId: agent.id, parentRunId,
      permissionMode, settings: {...agent.settings}, cron: options.cron, timezone: options.timezone,
      leadMinutes: options.cron ? options.leadMinutes : 0, timeoutMinutes: options.timeoutMinutes, retries: options.retries,
      presentation: options.presentation, forum: this.forum(channelId, options.forum),
      state: 'active', nextAt: options.cron ? cronTime(options.cron, options.timezone, now) : now, createdAt: now};
    return this.store.put('tasks', task);
  }

  update(taskId: string, channelId: string, raw: unknown, now = Date.now()): BackgroundTask {
    const current = this.get(taskId, channelId);
    if (current.state === 'deleted') throw new Error('任务已经删除。');
    if (current.bindingId !== this.service.binding(channelId).id) throw new Error('频道绑定已变化，请创建新计划。');
    // Zod applies nested defaults even inside partial/optional fields. An edit
    // must change only explicitly provided keys, preserving schedule settings.
    const parsed = editSchema.parse(raw);
    const patch = Object.fromEntries(Object.entries(parsed).filter(([key]) => Object.hasOwn(raw as object, key))) as Partial<z.infer<typeof taskSchema>>;
    const merged = taskSchema.parse({name: current.name, prompt: current.prompt, cron: current.cron, timezone: current.timezone, presentation: current.presentation,
      leadMinutes: current.leadMinutes, timeoutMinutes: current.timeoutMinutes, retries: current.retries, permission: current.permissionMode, ...patch});
    if (merged.cron && merged.permission === 'approval') throw new Error('定时任务不能等待人工审批。');
    const nextAt = 'cron' in patch || 'timezone' in patch ? merged.cron ? cronTime(merged.cron, merged.timezone, now) : undefined : current.nextAt;
    return this.store.put('tasks', {...current, name: merged.name, prompt: merged.prompt, cron: merged.cron, timezone: merged.timezone,
      leadMinutes: merged.leadMinutes, timeoutMinutes: merged.timeoutMinutes, retries: merged.retries, permissionMode: merged.permission!, nextAt,
      presentation: merged.presentation, forum: 'forum' in patch ? this.forum(channelId, patch.forum) : current.forum});
  }

  control(taskId: string, channelId: string, action: 'pause' | 'resume' | 'delete' | 'cancel', now = Date.now()) {
    const task = this.get(taskId, channelId);
    if (action === 'cancel') {
      for (const o of this.store.all('occurrences').filter(o => o.taskId === task.id && !terminal.has(o.state))) {
        this.store.put('occurrences', {...o, state: 'cancelled'});
        const runId = o.attempts.at(-1);
        if (runId) { this.service.cancel({runId, channelId}); const run = this.service.getRun(runId); this.service.saveRun({...run, deliveryMode: 'final', publishAt: now}); }
      }
      if (!task.cron) this.store.put('tasks', {...task, nextAt: undefined, state: 'paused'});
      return this.status(taskId, channelId);
    }
    if (action === 'resume' && task.bindingId !== this.service.binding(channelId).id) throw new Error('频道绑定已变化，请创建新计划。');
    if (task.state === 'deleted') throw new Error('任务已经删除。');
    this.store.put('tasks', {...task, state: action === 'delete' ? 'deleted' : action === 'pause' ? 'paused' : 'active', error: undefined,
      nextAt: action === 'resume' ? task.cron ? cronTime(task.cron, task.timezone, now) : task.nextAt : task.nextAt});
    return this.status(taskId, channelId);
  }

  runNow(taskId: string, channelId: string, requestId: string, now = Date.now()): TaskOccurrence {
    const task = this.get(taskId, channelId);
    if (task.state === 'deleted' || task.bindingId !== this.service.binding(channelId).id) throw new Error('计划已失效。');
    const key = `${task.id}:manual:${requestId}`;
    const previous = this.store.get('occurrences', key);
    if (previous) return previous;
    return this.store.transaction(() => this.begin(task, now, key));
  }

  private begin(task: BackgroundTask, scheduledAt: number, key = `${task.id}:${scheduledAt}`): TaskOccurrence {
    if (this.store.all('occurrences').some(o => o.taskId === task.id && !terminal.has(o.state))) {
      return this.store.put('occurrences', {id: key, taskId: task.id, scheduledAt, snapshot: task, state: 'skipped', attempts: [], error: '上一轮尚未结束，本轮已跳过。'});
    }
    const occurrence: TaskOccurrence = {id: key, taskId: task.id, scheduledAt, snapshot: {...task}, state: 'running', attempts: []};
    return this.attempt(occurrence);
  }

  private attempt(occurrence: TaskOccurrence): TaskOccurrence {
    const task = occurrence.snapshot;
    const localDate = new Intl.DateTimeFormat('en-CA', {timeZone: task.timezone, year: 'numeric', month: '2-digit', day: '2-digit'}).format(occurrence.scheduledAt);
    const run = this.service.background(task, occurrence.id, occurrence.attempts.length,
      `${task.prompt}\n\n[CodeOrbit 后台任务上下文]\n任务：${task.name}\n目标日期：${localDate}（${task.timezone}）\n计划投递时间：${new Date(occurrence.scheduledAt).toISOString()}\n本轮独立执行，结果由 CodeOrbit 自动投递。请在最终回复中提供完成的结果，并按附件说明交付文件。不要自行创建定时器或再次派生后台任务。`);
    this.service.saveRun({...run, presentation: task.presentation, forum: task.forum ? {...task.forum,
      title: task.forum.titleTemplate.replaceAll('{date}', localDate).replaceAll('{name}', task.name).slice(0, 100)} : undefined});
    return this.store.put('occurrences', {...occurrence, state: 'running', attempts: [...occurrence.attempts, run.id], retryAt: undefined});
  }

  async tick(now = Date.now()): Promise<void> {
    for (const task of this.store.all('tasks').filter(t => t.state === 'active' && t.nextAt !== undefined)) {
      if (task.nextAt! - task.leadMinutes * 60000 > now) continue;
      const binding = this.store.get('bindings', task.bindingId);
      if (!binding?.active || binding.projectId !== task.projectId) { this.store.put('tasks', {...task, state: 'paused', error: '频道绑定已变化。'}); continue; }
      if (this.service.config.discord.enabled && (!this.service.routing || !await this.service.routing.owns(task.channelId, task.bindingId))) continue;
      let due = task.nextAt!;
      if (task.cron) due = Math.max(due, cronTime(task.cron, task.timezone, now + task.leadMinutes * 60000 + 1, 'prev'));
      this.store.transaction(() => {
        const current = this.store.get('tasks', task.id)!;
        if (current.state !== 'active' || current.nextAt !== task.nextAt) return;
        this.store.put('tasks', {...current, nextAt: task.cron ? cronTime(task.cron, task.timezone, due) : undefined});
        if (!this.store.get('occurrences', `${task.id}:${due}`)) {
          if (now - due > 6 * 3600000) this.store.put('occurrences', {id: `${task.id}:${due}`, taskId: task.id, snapshot: task, scheduledAt: due, state: 'skipped', attempts: [], error: '超过六小时补跑窗口。'});
          else this.begin(task, due);
        }
      });
    }
    for (let occurrence of this.store.all('occurrences').filter(o => !terminal.has(o.state))) {
      const task = occurrence.snapshot;
      const run = this.store.get('runs', occurrence.attempts.at(-1)!);
      if (!run) continue;
      if (occurrence.state === 'retrying') {
        const binding = this.store.get('bindings', task.bindingId);
        if (!binding?.active) { this.store.put('occurrences', {...occurrence, state: 'cancelled', error: '频道绑定已变化。'}); continue; }
        if (task.cron && now >= occurrence.scheduledAt && !occurrence.noticeRunId) {
          this.store.transaction(() => {
            const notice = this.service.notice(task, `${occurrence.id}:delayed`, `「${task.name}」本轮执行失败，正在等待重试，完成后会补发结果。`, now);
            occurrence = this.store.put('occurrences', {...occurrence, noticeRunId: notice.id});
          });
        }
        if (now >= occurrence.retryAt!) { this.store.transaction(() => this.attempt(occurrence)); }
        continue;
      }
      if (!finishedStates.has(run.state) && now - run.createdAt >= task.timeoutMinutes * 60000) {
        this.service.cancel({runId: run.id});
        const current = this.service.getRun(run.id);
        this.service.saveRun({...current, stopReason: 'timeout', error: `后台任务超过 ${task.timeoutMinutes} 分钟（含排队）。`});
      }
      const current = this.service.getRun(run.id);
      if (finishedStates.has(current.state) && !current.holdsSlot) {
        if ((['failed', 'interrupted'].includes(current.state) || current.state === 'cancelled' && current.stopReason) && occurrence.attempts.length <= task.retries && now - occurrence.scheduledAt < 6 * 3600000) {
          this.store.put('occurrences', {...occurrence, state: 'retrying', retryAt: now + 60000});
          continue;
        }
        const state = current.state === 'succeeded' ? 'succeeded' : current.state === 'cancelled' ? 'cancelled' : 'failed';
        this.store.transaction(() => {
          this.service.saveRun({...current, deliveryMode: 'final', publishAt: occurrence.scheduledAt});
          this.store.put('occurrences', {...occurrence, state, error: current.error});
        });
      } else if (task.cron && now >= occurrence.scheduledAt && !occurrence.noticeRunId) {
        this.store.transaction(() => {
          const notice = this.service.notice(task, `${occurrence.id}:delayed`, `「${task.name}」尚未完成（当前 ${current.state}），完成后会补发结果。`, now);
          occurrence = this.store.put('occurrences', {...occurrence, noticeRunId: notice.id});
        });
      }
    }
  }
}
