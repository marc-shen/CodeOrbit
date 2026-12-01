import type { Config } from '../config/index.js';

export async function inspectDiscord(config: Config['discord']): Promise<{bot: string; applicationMatches: boolean; messageContentEnabled: boolean; missingGuildIds: string[]; inviteUrl: string}> {
  if (!config.token) throw new Error('缺少 DISCORD_BOT_TOKEN。');
  async function get<T>(path: string): Promise<T> {
    const response = await fetch(`https://discord.com/api/v10${path}`, {headers: {Authorization: `Bot ${config.token}`}, signal: AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error(`Discord 配置检查失败，HTTP ${response.status}。`);
    return await response.json() as T;
  }
  const [user, application, guilds] = await Promise.all([
    get<{username: string}>('/users/@me'), get<{id: string; flags: number}>('/oauth2/applications/@me'), get<{id: string}[]>('/users/@me/guilds'),
  ]);
  const params = new URLSearchParams({client_id: application.id, scope: 'bot applications.commands', permissions: '101392'});
  return {bot: user.username, applicationMatches: !config.applicationId || config.applicationId === application.id,
    messageContentEnabled: Boolean(application.flags & ((1 << 18) | (1 << 19))),
    missingGuildIds: config.guildIds.filter(id => !guilds.some(g => g.id === id)), inviteUrl: `https://discord.com/oauth2/authorize?${params}`};
}
