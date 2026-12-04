import { createHash } from 'node:crypto';
import type { Service } from '../core/service.js';
import type { Permission, Run } from '../core/types.js';
import { finishedStates } from '../core/types.js';
import { errorMessage, sleep } from '../core/util.js';
import { formatRun, messagePrefix, completionPrefix, formatCompletion } from './format.js';
import { OwnershipChangedError } from './routing.js';

export interface Publication {
  content: string;
  run: Run;
  permissions: Permission[];
  first: boolean;
  attachment?: Buffer;
  file?: {name: string; data: Buffer};
  nonce: string;
}
export interface MessageTransport {
  createForum?(payload: Publication): Promise<{threadId: string; messageId: string; createdAt: number}>;
  findForum?(run: Run): Promise<{threadId: string; messageId: string; createdAt: number} | undefined>;
  archiveForum?(channelId: string, bindingId: string): Promise<void>;
  ready(): boolean;
  owns?(channelId: string, bindingId?: string): Promise<boolean>;
  send(channelId: string, payload: Publication): Promise<string>;
  edit(channelId: string, messageId: string, payload: Publication): Promise<void>;
  delete(channelId: string, messageId: string): Promise<void>;
  find(channelId: string, prefix: string, nonce: string): Promise<string[]>;
}

export class Publisher {
  private timer?: NodeJS.Timeout;
  private flushing = false;
  private stopped = false;
  constructor(private service: Service, private transport: MessageTransport) {}
  start(): void { this.timer = setInterval(() => void this.flush(), 1200); }
  private nonce(runId: string, part: number | 'completion'): string { return createHash('sha256').update(`${runId}:${part}`).digest('hex').slice(0, 24); }

  async flush(): Promise<void> {
    if (this.flushing || this.stopped || !this.transport.ready()) return;
    this.flushing = true;
    try {
      await this.archiveExpired();
      for (const box of this.service.store.all('outbox')) {
        if (box.state === 'sent' && box.revision === box.sentRevision) continue;
        if (box.error && Date.now() - box.updatedAt < 10000) continue;
        try { await this.publish(box.runId); }
        catch (error) {
          const current = this.service.store.get('outbox', box.id)!;
          if (error instanceof OwnershipChangedError) {
            this.service.store.put('outbox', {...current, state: 'pending', attemptedPart: undefined, attemptedCompletion: undefined, error: undefined});
            continue;
          }
          this.service.store.put('outbox', {...current, state: current.attemptedPart !== undefined || current.attemptedCompletion || current.attemptedForum ? 'delivery_uncertain' : 'pending', error: errorMessage(error), updatedAt: Date.now()});
        }
      }
    } finally { this.flushing = false; }
  }

  private async publish(runId: string): Promise<void> {
    const store = this.service.store;
    let box = store.get('outbox', runId)!;
    const run = store.get('runs', runId)!;
    if (run.deliveryMode === 'silent') return;
    if (run.deliveryMode === 'final' && (!finishedStates.has(run.state) || run.holdsSlot)) return;
    if (run.publishAt && Date.now() < run.publishAt) return;
    if (this.transport.owns && !await this.transport.owns(box.channelId, run.bindingId)) return;
    const agent = run.agentId ? store.get('agents', run.agentId) : undefined;
    const targetBinding = run.forum?.bindingId ?? run.bindingId;
    if (run.forum) {
      if (this.transport.owns && !await this.transport.owns(run.forum.channelId, targetBinding)) return;
      if (!box.threadId && (!run.withdrawn || box.attemptedForum)) {
        if (!this.transport.createForum || !this.transport.findForum) throw new Error('当前传输不支持论坛投递。');
        const recovered = await this.transport.findForum(run);
        if (box.attemptedForum && !recovered) {
          store.put('outbox', {...box, state: 'delivery_uncertain', error: '论坛创建结果待核对，未重复创建。', updatedAt: Date.now()}); return;
        }
        if (!recovered) box = store.put('outbox', {...box, state: 'sending', attemptedForum: true});
        const post = recovered ?? await this.transport.createForum({content: formatRun(run, agent).parts[0]!, run,
          permissions: [], first: true, nonce: this.nonce(run.id, 0)});
        // A dated thread may have been updated several times. Reuse its latest
        // page set so a shorter correction also removes the previous tail.
        const prior = store.all('outbox').findLast(b => b.threadId === post.threadId && b.id !== box.id);
        box = store.put('outbox', {...box, threadId: post.threadId, messageIds: prior?.messageIds.length ? prior.messageIds : [post.messageId], attemptedForum: undefined,
          archiveAt: post.createdAt + run.forum.archiveAfterDays * 86400000, state: 'pending', error: undefined});
      }
    }
    const channelId = box.threadId ?? box.channelId;
    if (box.attemptedCompletion) {
      const found = await this.transport.find(channelId, completionPrefix(run, agent), this.nonce(run.id, 'completion'));
      if (!found.length) { store.put('outbox', {...box, state: 'delivery_uncertain', updatedAt: Date.now()}); return; }
      const messageId = found[0]!;
      store.put('messages', {id: messageId, channelId: channelId, runId: run.id, agentId: run.agentId, bindingId: run.bindingId, text: formatCompletion(run, agent)});
      box = store.put('outbox', {...box, completionMessageId: messageId, attemptedCompletion: undefined, state: 'pending', error: undefined});
      for (const duplicate of found.slice(1)) await this.transport.delete(channelId, duplicate);
    }
    if (box.attemptedPart !== undefined) {
      const part = box.attemptedPart;
      const found = await this.transport.find(channelId, messagePrefix(run, agent, part), this.nonce(run.id, part));
      if (!found.length) {
        store.put('outbox', {...box, state: 'delivery_uncertain', updatedAt: Date.now()});
        return;
      }
      const messageId = found[0]!;
      const messageIds = [...box.messageIds];
      messageIds[part] = messageId;
      store.put('messages', {id: messageId, channelId: channelId, runId: run.id, agentId: run.agentId, bindingId: run.bindingId, text: run.output});
      box = store.put('outbox', {...box, messageIds, attemptedPart: undefined, state: 'pending', error: undefined});
      for (const duplicate of found.slice(1)) await this.transport.delete(channelId, duplicate);
    }
    if (run.withdrawn) {
      for (const messageId of [...box.messageIds, box.completionMessageId].filter((id): id is string => Boolean(id))) {
        await this.transport.delete(channelId, messageId);
        const link = store.get('messages', messageId);
        if (link) store.put('messages', {...link, withdrawn: true});
      }
      const current = store.get('outbox', runId)!;
      store.put('outbox', {...current, state: 'sent', sentRevision: current.revision, messageIds: [], completionMessageId: undefined, error: undefined});
      return;
    }
    const permissions = store.all('permissions').filter(p => p.runId === run.id && p.state === 'pending');
    const formatted = formatRun(run, agent, permissions);
    const textParts = formatted.parts.length;
    const files = finishedStates.has(run.state) && !run.holdsSlot ? run.files ?? [] : [];
    for (const file of files) {
      const part = formatted.parts.length;
      formatted.parts.push(`${messagePrefix(run, agent, part)}\n📎 **文件**\n\`${file.name.replaceAll('`', 'ˋ')}\` · ${file.size.toLocaleString('en-US')} 字节`);
    }
    const revision = box.revision;
    for (let part = 0; part < formatted.parts.length; part++) {
      const currentRun = store.get('runs', runId)!;
      if (currentRun.withdrawn || currentRun.state !== run.state) return;
      const file = files[part - textParts];
      const payload: Publication = {content: formatted.parts[part]!, run, permissions, first: part === 0, attachment: part === textParts - 1 ? formatted.attachment : undefined, nonce: this.nonce(run.id, part),
        file: file ? {name: file.name, data: await this.service.fileData(run.id, file.id)} : undefined};
      if (store.get('runs', runId)!.withdrawn || store.get('runs', runId)!.state !== run.state) return;
      if (this.transport.owns && !await this.transport.owns(channelId, targetBinding)) return;
      let current = store.get('outbox', runId)!;
      let messageId = current.messageIds[part];
      if (messageId) {
        try { await this.transport.edit(channelId, messageId, payload); }
        catch (error) {
          if ((error as {code?: number}).code !== 10008) throw error;
          messageId = undefined;
        }
      }
      if (!messageId) {
        store.put('outbox', {...current, state: 'sending', attemptedPart: part});
        messageId = await this.transport.send(channelId, payload);
      }
      store.transaction(() => {
        current = store.get('outbox', runId)!;
        const messageIds = [...current.messageIds];
        messageIds[part] = messageId!;
        store.put('messages', {id: messageId!, channelId: channelId, bindingId: run.bindingId, agentId: run.agentId, runId: run.id, text: payload.content});
        store.put('outbox', {...current, messageIds, attemptedPart: undefined});
      });
    }
    for (const obsolete of store.get('outbox', runId)!.messageIds.slice(formatted.parts.length)) if (obsolete) await this.transport.delete(channelId, obsolete);
    const latest = store.get('runs', runId)!;
    if (latest.withdrawn || latest.state !== run.state) return;
    if (finishedStates.has(run.state) && !run.holdsSlot && !(run.presentation === 'report' && run.state === 'succeeded')) {
      const payload: Publication = {content: formatCompletion(run, agent), run, permissions: [], first: false, nonce: this.nonce(run.id, 'completion')};
      let completionId = store.get('outbox', runId)!.completionMessageId;
      if (completionId) {
        try { await this.transport.edit(channelId, completionId, payload); }
        catch (error) { if ((error as {code?: number}).code !== 10008) throw error; completionId = undefined; }
      }
      if (!completionId) {
        store.put('outbox', {...store.get('outbox', runId)!, state: 'sending', attemptedCompletion: true});
        completionId = await this.transport.send(channelId, payload);
      }
      store.transaction(() => {
        store.put('messages', {id: completionId!, channelId: channelId, runId: run.id, agentId: run.agentId, bindingId: run.bindingId, text: payload.content});
        store.put('outbox', {...store.get('outbox', runId)!, completionMessageId: completionId, attemptedCompletion: undefined});
      });
    }
    const current = store.get('outbox', runId)!;
    store.put('outbox', {...current, messageIds: current.messageIds.slice(0, formatted.parts.length), sentRevision: revision, state: current.revision === revision ? 'sent' : 'pending', error: undefined});
  }

  private async archiveExpired(now = Date.now()): Promise<void> {
    if (!this.transport.archiveForum) return;
    for (const box of this.service.store.all('outbox')) {
      if (!box.threadId || !box.archiveAt || box.archivedAt || box.archiveAt > now || now - (box.archiveCheckedAt ?? 0) < 60000) continue;
      const run = this.service.store.get('runs', box.runId);
      if (!run?.forum || box.state !== 'sent') continue;
      try {
        if (this.transport.owns && !await this.transport.owns(run.forum.channelId, run.forum.bindingId)) continue;
        await this.transport.archiveForum(box.threadId, run.forum.bindingId);
        this.service.store.put('outbox', {...box, archivedAt: now, archiveCheckedAt: now, archiveError: undefined});
      } catch (error) {
        this.service.store.put('outbox', {...box, archiveCheckedAt: now, archiveError: errorMessage(error)});
      }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    while (this.flushing) await sleep(20);
    await this.flush();
    this.stopped = true;
  }
}
