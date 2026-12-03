import { z } from 'zod';
import type { Backend } from './types.js';

export const permissionModes = ['yolo', 'approval', 'read-only', 'unattended'] as const;
export type PermissionMode = typeof permissionModes[number];
export const permissionModeSchema = z.enum(permissionModes);
export const permissionLabel = (mode?: PermissionMode): string => mode === 'yolo' ? 'YOLO（全部权限）' : mode === 'approval' ? '审批' : mode === 'unattended' ? '自动（工作区写入、联网、不弹审批）' : mode === 'read-only' ? '只读' : '沿用原生配置';

// Custom commands can run their own scripts before the model's tool policy runs.
export function permittedCommand(mode: PermissionMode | undefined, backend: Backend, name: string): boolean {
  return mode !== 'read-only' || (backend === 'codex' ? ['compact', 'rename', 'review'].includes(name) : name === 'compact');
}

export function codexPolicy(mode: PermissionMode) {
  return {
    approvalPolicy: mode === 'approval' ? 'on-request' : 'never',
    sandbox: mode === 'yolo' ? 'danger-full-access' : mode === 'approval' || mode === 'unattended' ? 'workspace-write' : 'read-only',
    sandboxPolicy: mode === 'yolo' ? {type: 'dangerFullAccess'} : mode === 'approval' || mode === 'unattended'
      ? {type: 'workspaceWrite', writableRoots: [], networkAccess: mode === 'unattended', excludeTmpdirEnvVar: true, excludeSlashTmp: true}
      : {type: 'readOnly', networkAccess: false},
  };
}

export function openCodePolicy(mode: PermissionMode) {
  return [
    {action: '*', resource: '*', effect: mode === 'yolo' ? 'allow' : mode === 'approval' ? 'ask' : 'deny'},
    ...(mode === 'yolo' ? [] : ['read', 'glob', 'grep'].map(action => ({action, resource: '*', effect: 'allow'}))),
  ];
}
