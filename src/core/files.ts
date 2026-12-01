import { constants } from 'node:fs';
import { open, mkdir, realpath, stat, writeFile, rename } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

export const maxFileBytes = 10 * 1024 * 1024;
export const maxRunFiles = 5;
export const fileChunkBytes = 256 * 1024;
export const fileSchema = z.object({id: z.string().uuid(), name: z.string().min(1).max(200), size: z.number().int().min(0).max(maxFileBytes), sha256: z.string().regex(/^[a-f0-9]{64}$/)});
export type RunFile = z.infer<typeof fileSchema>;
export const filesSchema = z.array(fileSchema).max(maxRunFiles);

export const fileInstructions = `CodeOrbit can deliver actual files to the user's Discord channel after your successful reply. When the user requests a file, or a file is the requested deliverable, include a top-level fenced block with language codeorbit-file and a JSON object with its existing path, for example:
\`\`\`codeorbit-file
{"path":"reports/result.md"}
\`\`\`
Use one block per file, at most ${maxRunFiles} files, each at most 10 MiB. Paths are relative to the current project (absolute paths inside it also work). Only regular files inside the project can be sent automatically; credentials, .env, private keys and internal state are excluded. Do not include this block just to quote an example. Do not claim an attachment was sent yourself; the bridge will upload it. Ordinary file links do not trigger an upload. A read-only session may send existing files but must not create or modify them. Use /file for a path explicitly provided by the user outside these automatic-delivery rules.`;

// Only top-level fences are directives. Examples inside a longer fence stay text.
export function extractFileRequests(text: string): {paths: string[]; text: string; errors: string[]} {
  const lines = text.split('\n'), paths: string[] = [], errors: string[] = [], visible: string[] = [];
  let fence: {char: string; length: number; directive: boolean; body: string[]} | undefined;
  for (const line of lines) {
    const marker = /^(`{3,}|~{3,})([^\r\n]*)\r?$/.exec(line);
    if (!fence && marker) { fence = {char: marker[1]![0]!, length: marker[1]!.length, directive: marker[2]!.trim() === 'codeorbit-file', body: []}; if (!fence.directive) visible.push(line); continue; }
    if (fence && marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) {
      if (fence.directive) {
        try { const request = z.object({path: z.string().min(1).max(4096)}).strict().parse(JSON.parse(fence.body.join('\n'))); if (!paths.includes(request.path)) paths.push(request.path); }
        catch { errors.push('文件发送标记无效，需要 JSON 对象及 path 字段。'); }
      } else visible.push(line);
      fence = undefined; continue;
    }
    if (fence?.directive) fence.body.push(line); else visible.push(line);
  }
  if (fence?.directive) errors.push('文件发送标记未闭合。');
  if (paths.length > maxRunFiles) errors.push(`每轮最多发送 ${maxRunFiles} 个文件，其余文件请用 /file 单独发送。`);
  return {paths: paths.slice(0, maxRunFiles), text: visible.join('\n').trim(), errors: errors.slice(0, maxRunFiles)};
}

function within(root: string, path: string): boolean { const rel = relative(root, path); return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel); }
const sensitive = (path: string): boolean => path.split(/[\\/]/).some(part => /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.codeorbit|\.codex|\.claude|\.npmrc|\.netrc|credentials(?:\.json)?|auth\.json|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|.*\.(?:pem|key|p12|pfx))$/i.test(part));
function fileName(path: string): string {
  const clean = basename(path).normalize('NFC').replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, '_');
  return [...clean].reduce((name, char) => name.length + char.length <= 180 ? name + char : name, '') || 'file';
}
const digest = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
export const snapshotPath = (directory: string, fileId: string): string => join(directory, 'files', z.string().uuid().parse(fileId));

export async function snapshotFile(directory: string, cwd: string, requested: string, automatic: boolean): Promise<RunFile> {
  if (!requested.trim() || requested.includes('\0') || requested.length > 4096) throw new Error('文件路径无效。');
  const expanded = requested.startsWith('~/') ? join(homedir(), requested.slice(2)) : requested;
  const target = await realpath(resolve(cwd, expanded));
  const root = await realpath(cwd);
  if (automatic && (!within(root, target) || sensitive(relative(root, target)) || sensitive(requested))) throw new Error('自动附件必须位于项目内且不属于凭据或内部状态；需要时请明确使用 /file path:...。');
  const before = await stat(target);
  if (!before.isFile()) throw new Error('只能发送普通文件，目录请先打包；设备和管道不可发送。');
  if (before.size > maxFileBytes) throw new Error('文件超过 CodeOrbit 当前的 10 MiB 限制，请压缩或拆分后发送。');
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let data: Buffer;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || await realpath(resolve(cwd, expanded)) !== target) throw new Error('读取期间文件发生变化，请重试。');
    // Bounded read even if the source is concurrently growing.
    const buffer = Buffer.alloc(opened.size + 1); let count = 0;
    while (count < buffer.length) { const {bytesRead} = await handle.read(buffer, count, buffer.length - count, count); if (!bytesRead) break; count += bytesRead; }
    const after = await handle.stat();
    if (count !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw new Error('读取期间文件发生变化，请重试。');
    data = buffer.subarray(0, count);
  } finally { await handle.close(); }
  const file: RunFile = {id: randomUUID(), name: fileName(target), size: data.length, sha256: digest(data)};
  await mkdir(join(directory, 'files'), {recursive: true, mode: 0o700});
  const path = snapshotPath(directory, file.id);
  await writeFile(path + '.tmp', data, {mode: 0o600, flag: 'wx'}); await rename(path + '.tmp', path);
  return fileSchema.parse(file);
}

export async function readFileChunk(directory: string, file: RunFile, offset: number): Promise<string> {
  fileSchema.parse(file);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) throw new Error('文件分块位置无效。');
  const handle = await open(snapshotPath(directory, file.id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat(); if (!info.isFile() || info.size !== file.size) throw new Error('附件快照已改变。');
    const buffer = Buffer.alloc(Math.min(fileChunkBytes, file.size - offset));
    let count = 0;
    while (count < buffer.length) { const {bytesRead} = await handle.read(buffer, count, buffer.length - count, offset + count); if (!bytesRead) throw new Error('附件快照不完整。'); count += bytesRead; }
    return buffer.toString('base64');
  } finally { await handle.close(); }
}

export async function assembleFile(file: RunFile, read: (offset: number) => Promise<string>): Promise<Buffer> {
  fileSchema.parse(file); const data = Buffer.alloc(file.size);
  for (let offset = 0; offset < file.size;) {
    const encoded = await read(offset);
    if (encoded.length > Math.ceil(fileChunkBytes / 3) * 4) throw new Error('附件分块过大。');
    const chunk = Buffer.from(encoded, 'base64');
    if (chunk.length !== Math.min(fileChunkBytes, file.size - offset)) throw new Error('附件分块大小不匹配。');
    chunk.copy(data, offset); offset += chunk.length;
  }
  if (digest(data) !== file.sha256) throw new Error('附件内容校验失败，请重新发送文件。');
  return data;
}
