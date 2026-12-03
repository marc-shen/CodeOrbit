import type { RunFile } from './files.js';
import type { ReceivedFile } from './uploads.js';
import type { PermissionMode } from './permissions.js';
export type Backend = 'codex' | 'opencode' | 'claude';
export const backends: Backend[] = ['codex', 'opencode', 'claude'];
export type RunState = 'queued' | 'starting' | 'running' | 'waiting_permission' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export const finishedStates = new Set<RunState>(['succeeded', 'failed', 'cancelled', 'interrupted']);

export interface ModelSettings { model?: string; effort?: string }
export interface ModelOption { id: string; name: string; description?: string; efforts: string[]; defaultEffort?: string; contextWindow?: number }
export interface ModelCatalog { models: ModelOption[]; defaults: ModelSettings }
export interface NativeCommand { name: string; description: string; acceptsArguments?: boolean }
export interface TokenUsage { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number; totalTokens?: number; costUsd?: number }
export interface QuotaWindow { name: string; usedPercent?: number; resetsAt?: number; usedUsd?: number; limitUsd?: number; status?: string }
export interface QuotaSnapshot { windows: QuotaWindow[]; observedAt: number; note?: string }
export interface UsageSnapshot {
  turn?: TokenUsage;
  session?: TokenUsage;
  contextTokens?: number;
  contextWindow?: number;
  model?: string;
  quota?: QuotaSnapshot;
  observedAt: number;
}
export interface NativeInspection { settings?: ModelSettings; usage?: UsageSnapshot; quota?: QuotaSnapshot }

export interface Project {
  id: string;
  hostId?: string;
  path: string;
  displayPath: string;
  concurrency: 'serial' | 'parallel';
  limit: number;
}

export interface Binding {
  id: string;
  channelId: string;
  guildId: string;
  projectId: string;
  defaultAgentId?: string;
  active: boolean;
  createdAt: number;
  discordAfter?: string;
}

export interface Agent {
  id: string;
  channelId: string;
  projectId: string;
  backend: Backend;
  name: string;
  storageIdentity: string;
  nativeSessionId?: string;
  state: 'preparing' | 'resuming' | 'ready' | 'failed' | 'reconciling' | 'blocked';
  error?: string;
  errorCode?: 'session_busy';
  permissionMode?: PermissionMode;
  settings?: ModelSettings;
  observedSettings?: ModelSettings;
  usage?: UsageSnapshot;
  createdAt: number;
}

export interface Run {
  presentation?: 'report';
  forum?: {channelId: string; bindingId: string; title: string; archiveAfterDays: number};
  taskId?: string;
  occurrenceId?: string;
  parentRunId?: string;
  deliveryMode?: 'stream' | 'final' | 'silent';
  publishAt?: number;
  stopReason?: 'shutdown' | 'timeout';
  id: string;
  hostId?: string;
  remoteSettled?: boolean;
  number: number;
  sourceId: string;
  userId: string;
  channelId?: string;
  inputMessageId?: string;
  bindingId?: string;
  projectId: string;
  cwd: string;
  agentId?: string;
  kind: 'agent' | 'shell' | 'file';
  deliverFiles?: boolean;
  files?: RunFile[];
  inputFiles?: ReceivedFile[];
  fileErrors?: string[];
  permissionMode?: PermissionMode;
  settings?: ModelSettings;
  nativeCommand?: {name: string; arguments: string};
  usage?: UsageSnapshot;
  observedSettings?: ModelSettings;
  input: string;
  state: RunState;
  holdsSlot: boolean;
  generation: string;
  runtimeId?: string;
  nativeSessionId?: string;
  nativeRunId?: string;
  output: string;
  outputTruncated?: boolean;
  activity?: string;
  error?: string;
  exitCode?: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  withdrawn?: boolean;
}

export interface Runtime {
  id: string;
  hostId?: string;
  runId: string;
  pid: number;
  identity: string;
  directory: string;
  state: 'active' | 'exited' | 'unknown';
}

export type PreparedInput = Pick<Run, 'presentation' | 'sourceId' | 'userId' | 'channelId' | 'bindingId' | 'inputMessageId' | 'projectId' | 'cwd' | 'agentId' | 'nativeSessionId' | 'kind' | 'input' | 'settings' | 'permissionMode' | 'nativeCommand' | 'deliverFiles' | 'inputFiles' | 'taskId' | 'occurrenceId' | 'parentRunId' | 'deliveryMode' | 'publishAt'>;

export interface BackgroundTask {
  presentation?: 'report';
  forum?: {channelId: string; bindingId: string; titleTemplate: string; archiveAfterDays: number};
  id: string;
  sourceId: string;
  name: string;
  prompt: string;
  userId: string;
  channelId: string;
  bindingId: string;
  projectId: string;
  parentAgentId?: string;
  parentRunId?: string;
  permissionMode: PermissionMode;
  settings: ModelSettings;
  cron?: string;
  timezone: string;
  leadMinutes: number;
  timeoutMinutes: number;
  retries: number;
  state: 'active' | 'paused' | 'deleted';
  nextAt?: number;
  createdAt: number;
  error?: string;
}

export interface TaskOccurrence {
  id: string;
  taskId: string;
  scheduledAt: number;
  snapshot: BackgroundTask;
  state: 'running' | 'retrying' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';
  attempts: string[];
  retryAt?: number;
  noticeRunId?: string;
  error?: string;
}

export interface MessageLink {
  id: string;
  channelId: string;
  bindingId?: string;
  agentId?: string;
  runId: string;
  text: string;
  withdrawn?: boolean;
}

export interface Permission {
  id: string;
  runId: string;
  generation: string;
  nativeId: string;
  description: string;
  choices: { id: string; label: string }[];
  state: 'pending' | 'answered' | 'cancelled';
  answer?: string;
}

export interface Outbox {
  threadId?: string;
  attemptedForum?: boolean;
  archiveAt?: number;
  archivedAt?: number;
  archiveError?: string;
  archiveCheckedAt?: number;
  id: string;
  runId: string;
  channelId: string;
  state: 'pending' | 'sending' | 'sent' | 'delivery_uncertain';
  revision: number;
  sentRevision: number;
  messageIds: string[];
  updatedAt: number;
  error?: string;
  attemptedPart?: number;
  completionMessageId?: string;
  attemptedCompletion?: boolean;
}

export interface ManagementOperation {
  id: string;
  bindingId: string;
  agentId: string;
  state: 'pending' | 'complete' | 'failed';
  error?: string;
}

export interface Selection {
  id: string;
  channelId: string;
  bindingId: string;
  type: 'switch' | 'history' | 'models';
  agentId?: string;
  backend?: Backend;
  entries: { id: string; label: string; description?: string }[];
  nextCursor?: string;
  createdAt: number;
}

export interface Receipt { id: string; result: unknown }
export interface InteractionRecord {
  id: string;
  channelId: string;
  bindingId?: string;
  userId: string;
  action: string;
  input: string;
  state: 'pending' | 'succeeded' | 'failed';
  response?: string;
  messageId?: string;
  sourceMessageId?: string;
  inputFiles?: ReceivedFile[];
  preparedInput?: PreparedInput;
  runId?: string;
  error?: string;
  createdAt: number;
  finishedAt?: number;
}
export interface Tables {
  tasks: BackgroundTask;
  occurrences: TaskOccurrence;
  hosts: ExecutionHost;
  projects: Project;
  bindings: Binding;
  agents: Agent;
  runs: Run;
  runtimes: Runtime;
  messages: MessageLink;
  permissions: Permission;
  outbox: Outbox;
  operations: ManagementOperation;
  selections: Selection;
  receipts: Receipt;
  interactions: InteractionRecord;
}

export interface ExecutionHost {
  id: string;
  ssh: string;
  directory: string;
  node: string;
  dataDir: string;
  workerId: string;
  storage: Record<Backend, string>;
  lastSeen?: number;
  error?: string;
}
export interface RemoteSnapshot {run: Run; permissions: Permission[]; agent?: Pick<Agent, 'state' | 'error' | 'errorCode'>}

export interface SessionInfo { id: string; title: string; cwd: string; updatedAt: number; status?: string }
export interface SessionPage { sessions: SessionInfo[]; cursor?: string }
export type AgentEvent =
  | { type: 'files'; files: RunFile[]; errors: string[] }
  | { type: 'remote'; snapshot: RemoteSnapshot }
  | { type: 'session'; id: string }
  | { type: 'started'; id: string }
  | { type: 'text'; text: string; replace?: boolean }
  | { type: 'tool'; text: string }
  | { type: 'usage'; usage: UsageSnapshot }
  | { type: 'settings'; settings: ModelSettings }
  | { type: 'permission'; id: string; description: string; choices: { id: string; label: string }[] }
  | { type: 'done'; status: 'succeeded' | 'failed' | 'cancelled'; error?: string; errorCode?: 'session_busy'; exitCode?: number };

export interface RunContext {
  finalOnly?: boolean;
  taskBridge?: {dataDir: string; runId: string; token: string; script: string};
  instructions?: string;
  cwd: string;
  sessionId?: string;
  input: string;
  requestId: string;
  permissionMode?: PermissionMode;
  settings?: ModelSettings;
  nativeCommand?: {name: string; arguments: string};
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  permission: (id: string, description: string, choices: { id: string; label: string }[]) => Promise<string>;
}

export interface Adapter {
  create(cwd: string): Promise<string | undefined>;
  resume(cwd: string, id: string): Promise<void>;
  list(cwd: string, cursor?: string): Promise<SessionPage>;
  run(context: RunContext): Promise<void>;
  close(): Promise<void>;
  models?(cwd: string): Promise<ModelCatalog>;
  commands?(cwd: string): Promise<NativeCommand[]>;
  inspect?(cwd: string, sessionId?: string): Promise<NativeInspection>;
  reconcile?(cwd: string, sessionId: string, requestId: string): Promise<boolean>;
}
