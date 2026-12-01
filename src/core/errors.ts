import type { Backend } from './types.js';

export const hasActiveWriter = (error: unknown): boolean => /already has an active writer/i.test(error instanceof Error ? error.message : String(error));

export class SessionBusyError extends Error {
  agentId?: string;
  constructor(readonly backend: Backend, readonly sessionId: string) {
    super(`该 ${backend === 'codex' ? 'Codex' : backend} 会话仍被另一个入口占用。请在原入口关闭该会话或退出对应客户端，释放占用后重试恢复。仅等待本轮回复结束不一定会释放占用。\n原生会话 ${sessionId}`);
    this.name = 'SessionBusyError';
  }
}
