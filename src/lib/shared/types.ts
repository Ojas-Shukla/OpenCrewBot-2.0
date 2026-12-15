// Types shared by the server and the browser. Everything here is plain JSON.

export type ApprovalMode = "ask" | "controlled" | "full";

export interface BotTools {
  /** Tavily search, extract and crawl. */
  webSearch: boolean;
  /** Read and update the bot's MEMORY.md. */
  memory: boolean;
  /** Let the model write one TypeScript function that calls several tools at once. */
  codeMode: boolean;
  /** A real browser (Playwright) the bot can drive. */
  browser: boolean;
  /** The bot may stop and ask you a question with a card in chat. */
  askUser: boolean;
}

export interface Bot {
  id: string;
  name: string;
  /** Lowercase handle used for @mentions in rooms. */
  handle: string;
  title: string;
  description: string;
  instructions: string;
  emoji: string;
  color: string;
  model: string;
  tools: BotTools;
  /** Connection ids this bot may use: `composio:<toolkit>` or `mcp:<serverId>`. */
  connections: string[];
  approval: ApprovalMode;
  controlledTools?: string[];
  skillIds?: string[];
  outputFormat?: string;
  fallbackModels?: string[];
  pinned: boolean;
  createdAt: string;
}

export type BotInput = Omit<Bot, "id" | "createdAt" | "handle" | "connections"> & { handle?: string; connections?: string[] };

export type RoomResponder = "auto" | "lead" | "everyone";

export interface Room {
  id: string;
  name: string;
  topic: string;
  emoji: string;
  memberIds: string[];
  leadId: string | null;
  responder: RoomResponder;
  pinned: boolean;
  createdAt: string;
}

export type RoomInput = Omit<Room, "id" | "createdAt">;

/** `dm:<botId>` or `room:<roomId>`. */
export type ConversationId = string;

export interface Source {
  title: string;
  url: string;
}

export type ToolStatus = "running" | "awaiting-approval" | "done" | "error" | "denied";

export type Part =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | {
      kind: "tool";
      toolCallId: string;
      name: string;
      label: string;
      detail?: string;
      status: ToolStatus;
      preview?: string;
      sources?: Source[];
    }
  | {
      kind: "question";
      toolCallId: string;
      question: string;
      options: { label: string; description?: string }[];
      answer?: string;
    };

export type MessageStatus = "streaming" | "done" | "error" | "stopped";

export interface RouteNote {
  by: "mention" | "jev" | "lead" | "everyone" | "handoff";
  confidence?: number;
}

export interface ChatMessage {
  id: string;
  conversationId: ConversationId;
  role: "user" | "bot" | "notice";
  botId?: string;
  executionId?: string;
  roomRunId?: string;
  roomTaskId?: string;
  createdAt: string;
  status: MessageStatus;
  parts: Part[];
  model?: string;
  usage?: { input: number; output: number; costUsd: number | null };
  route?: RouteNote;
  error?: string;
}

export interface ConversationSummary {
  id: ConversationId;
  lastMessage?: { text: string; createdAt: string; author: string };
  running: string[];
  unread: number;
}

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  context: number;
  tools: boolean;
  reasoning: boolean;
  vision: boolean;
  inputPerM: number | null;
  outputPerM: number | null;
  live: boolean;
}

export interface AppStatus {
  mock: boolean;
  keys: { huggingFace: boolean; groq: boolean; tavily: boolean; jev: boolean; browserbase: boolean; composio: boolean };
  dataDir: string;
}

/** Events the server pushes to the browser over one SSE stream. */
export type ServerEvent =
  | { type: "message"; message: ChatMessage }
  | { type: "delta"; conversationId: ConversationId; messageId: string; partIndex: number; kind: "text" | "reasoning"; delta: string }
  | { type: "running"; conversationId: ConversationId; botIds: string[] }
  | { type: "bots-changed" }
  | { type: "rooms-changed" }
  | { type: "memory-changed"; botId: string }
  /** A bot's Browserbase live view opened (url) or closed (null). */
  | { type: "browser-session"; botId: string; liveUrl: string | null }
  | { type: "connections-changed" };

/** An app from Composio's catalog, with this install's connection state. */
export interface ComposioApp {
  slug: string;
  name: string;
  logo?: string;
  connected: boolean;
}

/** A remote MCP server you added. The token never leaves the server. */
export interface McpServer {
  id: string;
  name: string;
  url: string;
  hasToken: boolean;
  headerNames: string[];
}

export interface ConnectionsState {
  composio: { enabled: boolean; apps: ComposioApp[]; error?: string };
  mcpServers: McpServer[];
}

/** Something a bot can be given access to. */
export interface ConnectionOption {
  id: string;
  name: string;
  kind: "composio" | "mcp";
  logo?: string;
}


// Durable orchestration records. These are separate from chat messages so a
// workflow can be inspected, retried, and recovered independently of a UI session.
export type ExecutionRunStatus = "planned" | "running" | "completed" | "failed" | "cancelled";
export type ExecutionTaskStatus = "pending" | "running" | "completed" | "failed" | "blocked" | "cancelled";

export interface ExecutionTask {
  id: string;
  runId: string;
  title: string;
  description: string;
  assignedBotId: string;
  dependencies: string[];
  status: ExecutionTaskStatus;
  attempts: number;
  maxAttempts: number;
  approvalPolicy: ApprovalMode;
  approvals: ExecutionApproval[];
  output?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
  createdAt: string;
  timeoutMs?: number;
  model?: string;
}

export interface ExecutionRun {
  id: string;
  name: string;
  instruction: string;
  status: ExecutionRunStatus;
  taskIds: string[];
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
  projectId?: string;
}

export interface ExecutionTaskInput {
  /** Stable key within the submitted plan; dependencies refer to these keys. */
  key: string;
  title: string;
  description: string;
  assignedBotId: string;
  dependencies?: string[];
  maxAttempts?: number;
  timeoutMs?: number;
  model?: string;
}

export type MemoryScope = "individual" | "room" | "project" | "user";

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  ownerId: string;
  content: string;
  source: string;
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "cancelled" | "expired";

export interface ExecutionApproval {
  id: string;
  toolName: string;
  action: string;
  status: ApprovalStatus;
  requestedAt: string;
  resolvedAt?: string;
}

export interface ApprovalRequest {
  id: string;
  botId: string;
  conversationId?: string;
  runId?: string;
  taskId?: string;
  toolName: string;
  action: string;
  preview: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt?: string;
  resolvedAt?: string;
  resolution?: "allow_once" | "allow_always" | "reject";
  toolCallId?: string;
}

export interface AuditEvent {
  id: string;
  type: string;
  createdAt: string;
  data: unknown;
}

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  instruction: string;
  taskTemplates: ExecutionTaskInput[];
  createdAt: string;
  updatedAt: string;
}

export type ScheduledWorkflowStatus = "active" | "paused";

export interface ScheduledWorkflow {
  id: string;
  name: string;
  workflowId: string;
  cron: string;
  status: ScheduledWorkflowStatus;
  nextRunAt?: string;
  lastRunAt?: string;
  lastRunStatus?: ExecutionRunStatus;
  lastExecutionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReusableSkill {
  id: string;
  name: string;
  category: "research" | "analysis" | "writing" | "development" | "sales";
  description: string;
  instructions: string;
  outputFormat: string;
  tools: string[];
  createdAt: string;
  updatedAt: string;
}

export type CollaborationEventType = "handoff" | "intermediate" | "question" | "challenge" | "verification_request" | "verification" | "review";

export interface CollaborationRecord {
  id: string;
  roomId: string;
  runId?: string;
  fromBotId: string;
  toBotId?: string;
  type: CollaborationEventType;
  content: string;
  status: "open" | "resolved";
  response?: string;
  createdAt: string;
  resolvedAt?: string;
}

export type RoomRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type RoomTaskKind = "response" | "handoff" | "question" | "verification" | "correction" | "review";
export type RoomTaskStatus = "pending" | "running" | "completed" | "failed";

export interface RoomRunTask {
  id: string;
  botId: string;
  kind: RoomTaskKind;
  depth: number;
  status: RoomTaskStatus;
  route?: RouteNote;
  error?: string;
}

export interface RoomRun {
  id: string;
  roomId: string;
  userMessageId: string;
  status: RoomRunStatus;
  tasks: RoomRunTask[];
  createdAt: string;
  updatedAt: string;
  error?: string;
}
