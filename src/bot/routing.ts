import { ChannelType, type Client } from 'discord.js';
import type { Service } from '../core/service.js';
import type { Binding } from '../core/types.js';
import { id } from '../core/util.js';

export interface ChannelRouting {
  owns(channelId: string, bindingId?: string, eventId?: string): Promise<boolean>;
  bind(channelId: string, guildId: string, path: string, host: string, eventId?: string): Promise<Binding>;
  unbind(channelId: string): Promise<void>;
}
export interface Route { host: string; device: string; binding: string }
export class OwnershipChangedError extends Error { constructor() { super('频道归属已变化，暂停发送。'); } }
const marker = /^\[codeorbit:v1 host=([a-zA-Z0-9_-]+) device=([a-f0-9-]{36}) binding=([a-f0-9-]{36})\]$/;
export function readRoute(topic: string | null): Route | undefined {
  const lines = (topic ?? '').split('\n').filter(line => line.startsWith('[codeorbit:'));
  if (lines.length !== 1) return;
  const match = marker.exec(lines[0]!);
  return match ? {host: match[1]!, device: match[2]!, binding: match[3]!} : undefined;
}
export function routeTopic(topic: string | null, route?: Route): string {
  const text = (topic ?? '').split('\n').filter(line => !line.startsWith('[codeorbit:')).join('\n').trimEnd();
  const next = [text, route && `[codeorbit:v1 host=${route.host} device=${route.device} binding=${route.binding}]`].filter(Boolean).join('\n');
  if (next.length > 1024) throw new Error('频道主题空间不足，请缩短主题后重新绑定。');
  return next;
}

// Discord is the authority. Never infer ownership from an old local binding,
// cached channel, or another machine's availability. No machine-to-machine RPC.
export class DiscordRouting implements ChannelRouting {
  constructor(private service: Service, private client: Client) {}
  private async channel(channelId: string) {
    const channel = await this.client.channels.fetch(channelId, {force: true});
    if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildForum)) throw new Error('项目绑定需要文字频道或论坛频道。');
    return channel;
  }
  async owns(channelId: string, bindingId?: string, eventId?: string): Promise<boolean> {
    if (!this.client.isReady()) return false;
    if (!this.service.store.all('bindings').some(b => b.channelId === channelId)) return false;
    const channel = await this.channel(channelId);
    const route = readRoute(channel.topic);
    if (!route || route.device !== this.service.hosts.owner) return false;
    const binding = this.service.store.get('bindings', route.binding);
    if (!binding || binding.channelId !== channelId || binding.guildId !== channel.guildId || (bindingId && binding.id !== bindingId)) return false;
    if (binding.discordAfter && eventId && /^\d{17,20}$/.test(eventId) && BigInt(eventId) <= BigInt(binding.discordAfter)) return false;
    if ((this.service.project(binding.projectId).hostId ?? 'local') !== 'local') return false;
    // Also finishes a binding interrupted after Discord accepted the topic write.
    this.activate(binding);
    return true;
  }
  private activate(binding: Binding): Binding {
    return this.service.store.transaction(() => {
      for (const old of this.service.store.all('bindings').filter(b => b.channelId === binding.channelId && b.active && b.id !== binding.id)) this.service.store.put('bindings', {...old, active: false});
      return binding.active ? binding : this.service.store.put('bindings', {...binding, active: true});
    });
  }
  async bind(channelId: string, guildId: string, path: string, host: string, eventId?: string): Promise<Binding> {
    if (!this.service.isDevice(host)) throw new Error(`请在 ${host} 上运行此命令；当前设备为 ${this.service.deviceName}。`);
    const project = await this.service.ensureProject(path);
    const channel = await this.channel(channelId);
    if (channel.guildId !== guildId) throw new Error('频道不属于指定服务器。');
    const current = readRoute(channel.topic);
    const previous = this.service.store.all('bindings').filter(b => b.channelId === channelId && b.projectId === project.id).at(-1);
    if (previous && current?.device === this.service.hosts.owner && current.binding === previous.id) return this.activate(previous);
    const discordAfter = eventId && /^\d{17,20}$/.test(eventId) ? eventId : String(BigInt(Date.now() - 1420070400000) << 22n);
    const binding: Binding = {id: id(), channelId, guildId, projectId: project.id, defaultAgentId: previous?.defaultAgentId, active: false, createdAt: Date.now(), discordAfter};
    const topic = routeTopic(channel.topic, {host: this.service.deviceName, device: this.service.hosts.owner, binding: binding.id});
    this.service.store.put('bindings', binding);
    try { await channel.setTopic(topic, 'CodeOrbit project binding'); }
    catch (error) { throw new Error('无法保存频道归属。请确认机器人具有“管理频道”权限，然后重试绑定。', {cause: error}); }
    if (!await this.owns(channelId, binding.id)) throw new Error('频道绑定已被另一条绑定命令更改，请查看频道主题后重试。');
    return this.service.binding(channelId);
  }
  async unbind(channelId: string): Promise<void> {
    if (!await this.owns(channelId)) throw new Error('当前频道不属于本设备。');
    const binding = this.service.binding(channelId);
    const channel = await this.channel(channelId);
    if (readRoute(channel.topic)?.binding !== binding.id) throw new Error('频道归属已变化。');
    await channel.setTopic(routeTopic(channel.topic), 'CodeOrbit project unbind');
    this.service.unbind(channelId);
  }
}
