import type {
  AppStatus,
  Bot,
  BotInput,
  ChatMessage,
  ComposioApp,
  ConnectionsState,
  ConversationId,
  ConversationSummary,
  McpServer,
  ModelOption,
  Room,
  RoomInput,
  ExecutionRun,
  ExecutionTask,
  ReusableSkill,
  ApprovalRequest,
  WorkflowTemplate,
  ScheduledWorkflow,
  CollaborationRecord,
  AuditEvent,
  ServerEvent,
} from "@/lib/shared/types";

const TOKEN_KEY = "opencrewbot:access-token";
const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL?.trim().replace(/\/+$/, "") ?? "";

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

function apiUrl(path: string): string {
  return `${API_BASE_URL}${path}`;
}

function accessToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function clearAccessToken(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // The browser may disable storage.
  }
}

function markUnauthorized(): void {
  clearAccessToken();
  if (typeof window !== "undefined") window.dispatchEvent(new Event("opencrewbot:unauthorized"));
}

function requestHeaders(initial?: HeadersInit): Headers {
  const headers = new Headers(initial);
  const token = accessToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

async function call<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const headers = requestHeaders(init?.headers);
  if (init?.json !== undefined) headers.set("Content-Type", "application/json");
  const res = await fetch(apiUrl(path), {
    ...init,
    headers,
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    if (res.status === 401) markUnauthorized();
    throw new ApiError(data.error || `Request failed (${res.status})`, res.status);
  }
  return data;
}

async function login(password: string): Promise<void> {
  const res = await fetch(apiUrl("/api/auth/login"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
  if (!res.ok) throw new ApiError(data.error || `Login failed (${res.status})`, res.status);
  if (!data.token) throw new ApiError("The server returned no access token.", res.status);
  try {
    window.sessionStorage.setItem(TOKEN_KEY, data.token);
  } catch {
    throw new Error("Browser session storage is unavailable; sign-in cannot be kept for this tab.");
  }
}

async function streamEvents(
  signal: AbortSignal,
  onEvent: (event: ServerEvent) => void,
  onOpen: () => void,
): Promise<void> {
  const res = await fetch(apiUrl("/api/events"), { headers: requestHeaders(), signal });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status === 401) markUnauthorized();
    throw new ApiError(data.error || `Event stream failed (${res.status})`, res.status);
  }
  if (!res.body) throw new Error("The server did not provide an event stream.");
  onOpen();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
    let separator = buffer.indexOf("\n\n");
    while (separator !== -1) {
      const block = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) onEvent(JSON.parse(data) as ServerEvent);
      separator = buffer.indexOf("\n\n");
    }
  }
}

const conv = (id: ConversationId) => `/api/conversations/${encodeURIComponent(id)}`;

export interface Bootstrap {
  status: AppStatus;
  bots: Bot[];
  rooms: Room[];
  conversations: ConversationSummary[];
  models: ModelOption[];
  /** botId → Browserbase live view URL for bots with an open browser. */
  liveViews: Record<string, string>;
}

export const api = {
  login,
  logout: clearAccessToken,
  streamEvents,
  bootstrap: () => call<Bootstrap>("/api/bootstrap"),
  models: (refresh = false) => call<{ models: ModelOption[] }>(`/api/models${refresh ? "?refresh=1" : ""}`),
  createBot: (input: BotInput) => call<{ bot: Bot }>("/api/bots", { method: "POST", json: input }),
  updateBot: (id: string, patch: Partial<BotInput>) => call<{ bot: Bot }>(`/api/bots/${id}`, { method: "PATCH", json: patch }),
  deleteBot: (id: string) => call(`/api/bots/${id}`, { method: "DELETE" }),
  getMemory: (id: string) => call<{ content: string; path: string; limit: { lines: number; bytes: number } }>(`/api/bots/${id}/memory`),
  saveMemory: (id: string, content: string) => call<{ content: string }>(`/api/bots/${id}/memory`, { method: "PUT", json: { content } }),
  createRoom: (input: RoomInput) => call<{ room: Room }>("/api/rooms", { method: "POST", json: input }),
  updateRoom: (id: string, patch: Partial<RoomInput>) => call<{ room: Room }>(`/api/rooms/${id}`, { method: "PATCH", json: patch }),
  deleteRoom: (id: string) => call(`/api/rooms/${id}`, { method: "DELETE" }),
  messages: (id: ConversationId) => call<{ messages: ChatMessage[]; running: string[] }>(`${conv(id)}/messages`),
  send: (id: ConversationId, text: string) => call<{ message: ChatMessage }>(`${conv(id)}/messages`, { method: "POST", json: { text } }),
  approve: (id: ConversationId, botId: string, toolCallId: string, approve: boolean, always = false) =>
    call(`${conv(id)}/approval`, { method: "POST", json: { botId, toolCallId, approve, always } }),
  answer: (id: ConversationId, botId: string, toolCallId: string, answer: string) =>
    call(`${conv(id)}/answer`, { method: "POST", json: { botId, toolCallId, answer } }),
  stop: (id: ConversationId) => call(`${conv(id)}/stop`, { method: "POST" }),
  clear: (id: ConversationId) => call(`${conv(id)}/clear`, { method: "POST" }),
  read: (id: ConversationId) => call(`${conv(id)}/read`, { method: "POST" }),
  connections: () => call<ConnectionsState>("/api/connections"),
  searchApps: (q: string) => call<{ apps: ComposioApp[] }>(`/api/connections/composio/search?q=${encodeURIComponent(q)}`),
  connectApp: (slug: string) => call<{ redirectUrl: string }>("/api/connections/composio/connect", { method: "POST", json: { slug } }),
  disconnectApp: (slug: string) => call("/api/connections/composio/disconnect", { method: "POST", json: { slug } }),
  connectionsChanged: () => call("/api/connections/changed", { method: "POST" }),
  addMcpServer: (input: { name: string; url: string; token?: string; headers?: Record<string, string> }) =>
    call<{ server: McpServer }>("/api/connections/mcp", { method: "POST", json: input }),
  removeMcpServer: (id: string) => call(`/api/connections/mcp/${id}`, { method: "DELETE" }),
  testMcpServer: (id: string) => call<{ tools: number }>(`/api/connections/mcp/${id}/test`, { method: "POST" }),
  executions: () => call<{ executions: Array<{ run: ExecutionRun; tasks: ExecutionTask[] }> }>("/api/executions"),
  createExecution: (input: { name: string; instruction: string; tasks: Array<{ key: string; title: string; description: string; assignedBotId: string; dependencies?: string[]; maxAttempts?: number; timeoutMs?: number }> }) =>
    call<{ execution: ExecutionRun }>("/api/executions", { method: "POST", json: input }),
  runExecution: (id: string) => call<{ ok: boolean }>(`/api/executions/${id}/run`, { method: "POST" }),
  cancelExecution: (id: string) => call<{ execution: ExecutionRun }>(`/api/executions/${id}/cancel`, { method: "POST" }),
  chiefOfStaffConfig: () => call<{ plannerBotId: string | null; bots: Bot[] }>("/api/chief-of-staff"),
  setChiefOfStaffBot: (plannerBotId: string) => call("/api/chief-of-staff", { method: "PUT", json: { plannerBotId } }),
  chiefOfStaff: (instruction: string, execute = false, plannerBotId?: string) =>
    call<{ execution: ExecutionRun; tasks: ExecutionTask[] }>("/api/chief-of-staff", { method: "POST", json: { instruction, execute, plannerBotId } }),
  factory: (instruction: string, name?: string, model?: string) =>
    call<{ bot: Bot }>("/api/bots/factory", { method: "POST", json: { instruction, name, model } }),
  skills: () => call<{ skills: ReusableSkill[] }>("/api/skills"),
  approvals: () => call<{ approvals: ApprovalRequest[] }>("/api/approvals"),
  audit: () => call<{ events: AuditEvent[] }>("/api/audit"),
  resolveApproval: (id: string, resolution: "allow_once" | "allow_always" | "reject") =>
    call<{ approval: ApprovalRequest }>(`/api/approvals/${id}`, { method: "POST", json: { resolution } }),
  workflows: () => call<{ workflows: WorkflowTemplate[] }>("/api/workflows"),
  createWorkflow: (input: { name: string; description: string; instruction: string; taskTemplates: Array<{ key: string; title: string; description: string; assignedBotId: string; dependencies?: string[] }> }) =>
    call<{ workflow: WorkflowTemplate }>("/api/workflows", { method: "POST", json: input }),
  schedules: () => call<{ schedules: ScheduledWorkflow[]; runs: ExecutionRun[] }>("/api/workflows/scheduled"),
  createSchedule: (input: { name: string; workflowId: string; cron: string }) =>
    call<{ schedule: ScheduledWorkflow }>("/api/workflows/scheduled", { method: "POST", json: input }),
  setScheduleStatus: (id: string, status: "active" | "paused") =>
    call<{ schedule: ScheduledWorkflow }>(`/api/workflows/scheduled/${id}`, { method: "PATCH", json: { status } }),
  runSchedule: (id: string) => call<{ execution: ExecutionRun }>(`/api/workflows/scheduled/${id}`, { method: "POST" }),
  sharedMemory: (scope: "room" | "project" | "user", ownerId: string) =>
    call<{ content: string }>(`/api/shared-memory/${scope}/${encodeURIComponent(ownerId)}`),
  saveSharedMemory: (scope: "room" | "project" | "user", ownerId: string, content: string, reason?: string) =>
    call<{ content: string }>(`/api/shared-memory/${scope}/${encodeURIComponent(ownerId)}`, { method: "PUT", json: { content, reason } }),
  collaboration: (roomId?: string) =>
    call<{ records: CollaborationRecord[] }>(`/api/collaboration${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ""}`),
  createCollaboration: (input: Omit<CollaborationRecord, "id" | "createdAt" | "status">) =>
    call<{ record: CollaborationRecord }>("/api/collaboration", { method: "POST", json: input }),
};
