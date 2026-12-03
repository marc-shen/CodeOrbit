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
          this.service.store.put('outbox', {...current, state: current.attemptedPart !== undefined || current.attemptedCompletion ? 'delivery_uncertain' : 'pending', error: errorMessage(error), updatedAt: Date.now()});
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
    if (box.attemptedCompletion) {
      const found = await this.transport.find(box.channelId, completionPrefix(run, agent), this.nonce(run.id, 'completion'));
      if (!found.length) { store.put('outbox', {...box, state: 'delivery_uncertain', updatedAt: Date.now()}); return; }
      const messageId = found[0]!;
      store.put('messages', {id: messageId, channelId: box.channelId, runId: run.id, agentId: run.agentId, bindingId: run.bindingId, text: formatCompletion(run, agent)});
      box = store.put('outbox', {...box, completionMessageId: messageId, attemptedCompletion: undefined, state: 'pending', error: undefined});
      for (const duplicate of found.slice(1)) await this.transport.delete(box.channelId, duplicate);
    }
    if (box.attemptedPart !== undefined) {
      const part = box.attemptedPart;
      const found = await this.transport.find(box.channelId, messagePrefix(run, agent, part), this.nonce(run.id, part));
      if (!found.length) {
        store.put('outbox', {...box, state: 'delivery_uncertain', updatedAt: Date.now()});
        return;
      }
      const messageId = found[0]!;
      const messageIds = [...box.messageIds];
      messageIds[part] = messageId;
      store.put('messages', {id: messageId, channelId: box.channelId, runId: run.id, agentId: run.agentId, bindingId: run.bindingId, text: run.output});
      box = store.put('outbox', {...box, messageIds, attemptedPart: undefined, state: 'pending', error: undefined});
      for (const duplicate of found.slice(1)) await this.transport.delete(box.channelId, duplicate);
    }
    if (run.withdrawn) {
      for (const messageId of [...box.messageIds, box.completionMessageId].filter((id): id is string => Boolean(id))) {
        await this.transport.delete(box.channelId, messageId);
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
      if (this.transport.owns && !await this.transport.owns(box.channelId, run.bindingId)) return;
      let current = store.get('outbox', runId)!;
      let messageId = current.messageIds[part];
      if (messageId) {
        try { await this.transport.edit(box.channelId, messageId, payload); }
        catch (error) {
          if ((error as {code?: number}).code !== 10008) throw error;
          messageId = undefined;
        }
      }
      if (!messageId) {
        store.put('outbox', {...current, state: 'sending', attemptedPart: part});
        messageId = await this.transport.send(box.channelId, payload);
      }
      store.transaction(() => {
        current = store.get('outbox', runId)!;
        const messageIds = [...current.messageIds];
        messageIds[part] = messageId!;
        store.put('messages', {id: messageId!, channelId: box.channelId, bindingId: run.bindingId, agentId: run.agentId, runId: run.id, text: payload.content});
        store.put('outbox', {...current, messageIds, attemptedPart: undefined});
      });
    }
    for (const obsolete of store.get('outbox', runId)!.messageIds.slice(formatted.parts.length)) if (obsolete) await this.transport.delete(box.channelId, obsolete);
    const latest = store.get('runs', runId)!;
    if (latest.withdrawn || latest.state !== run.state) return;
    if (finishedStates.has(run.state) && !run.holdsSlot) {
      const payload: Publication = {content: formatCompletion(run, agent), run, permissions: [], first: false, nonce: this.nonce(run.id, 'completion')};
      let completionId = store.get('outbox', runId)!.completionMessageId;
      if (completionId) {
        try { await this.transport.edit(box.channelId, completionId, payload); }
        catch (error) { if ((error as {code?: number}).code !== 10008) throw error; completionId = undefined; }
      }
      if (!completionId) {
        store.put('outbox', {...store.get('outbox', runId)!, state: 'sending', attemptedCompletion: true});
        completionId = await this.transport.send(box.channelId, payload);
      }
      store.transaction(() => {
        store.put('messages', {id: completionId!, channelId: box.channelId, runId: run.id, agentId: run.agentId, bindingId: run.bindingId, text: payload.content});
        store.put('outbox', {...store.get('outbox', runId)!, completionMessageId: completionId, attemptedCompletion: undefined});
      });
    }
    const current = store.get('outbox', runId)!;
    store.put('outbox', {...current, messageIds: current.messageIds.slice(0, formatted.parts.length), sentRevision: revision, state: current.revision === revision ? 'sent' : 'pending', error: undefined});
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    while (this.flushing) await sleep(20);
    await this.flush();
    this.stopped = true;
  }
}
