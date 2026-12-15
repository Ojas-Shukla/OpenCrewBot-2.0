// The agent harness glue. Mastra's AgentController owns the agent loop,
// sessions, thread history, tool approvals and ask-user suspensions. This file
// gives each bot one controller, each conversation one session, and folds the
// controller's events into the chat messages the UI renders.
import { Agent } from "@mastra/core/agent";
import { AgentController, type AgentControllerEvent, type Session } from "@mastra/core/agent-controller";
import type { MastraBrowser } from "@mastra/core/browser";
import { LibSQLStore } from "@mastra/libsql";
import { Memory } from "@mastra/memory";
import { randomUUID } from "node:crypto";
import type { Bot, ChatMessage, ConversationId, Part, RouteNote } from "@/lib/shared/types";
import { MASTRA_DB_URL, OWNER_ID, isMock } from "./config";
import { conversationGeneration, getApprovalRequest, getBot, listApprovalRequests, listSkills, saveBot, saveMessage, transitionPendingApproval, writeAuditEvent } from "./db";
import { createApprovalRequest } from "./approvals";
import { applyApprovalDecision, mayAutoApprove, redactSensitiveValue } from "./execution-policy";
import { publish } from "./bus";
import { costUsd, findModel, resolveModelConfiguration } from "./models";
import { createMockModel } from "./mock-model";
import { announceLiveView, createSession, releaseSession } from "./browserbase";
import { buildConnectorTools, connectionsVersion } from "./connectors";
import { systemPrompt } from "./prompt";
import { buildTools, toolCategory, toolLabel, toolPreview, toolSources } from "./tools";

// ── shared state that must survive Next.js hot reloads ─────────────────

interface BotRuntime {
  signature: string;
  /** The latest saved bot; the system prompt reads it on every model call. */
  holder: { bot: Bot };
  controller: AgentController;
  ready: Promise<void>;
  /** Disconnects the bot's MCP servers. */
  closeConnectors: () => Promise<void>;
}

interface State {
  storage: LibSQLStore;
  runtimes: Map<string, BotRuntime>;
  /** `${conversationId}|${botId}` → live session */
  sessions: Map<string, Session>;
  /** `${conversationId}|${botId}` → tail of that bot's turn queue */
  chains: Map<string, Promise<unknown>>;
  /** conversationId → bots with a turn in flight */
  running: Map<ConversationId, Set<string>>;
  /** `${conversationId}|${botId}` → the turn currently folding events */
  folders: Map<string, TurnFolder>;
  /** conversationId → bumped by Stop, so turns queued before it never start */
  stopEpoch: Map<ConversationId, number>;
}

const g = globalThis as unknown as { __opencrewbotRuntime?: State };
const state: State = (g.__opencrewbotRuntime ??= {
  storage: new LibSQLStore({ id: "opencrewbot-mastra", url: MASTRA_DB_URL }),
  runtimes: new Map(),
  sessions: new Map(),
  chains: new Map(),
  running: new Map(),
  folders: new Map(),
  stopEpoch: new Map(),
});

const key = (conversationId: ConversationId, botId: string) => `${conversationId}|${botId}`;

// ── one controller per bot ──────────────────────────────────────────────

/** Settings that need a new controller when they change. Persona text doesn't:
 * the system prompt is rebuilt from the latest bot on every model call. */
async function signatureOf(bot: Bot): Promise<string> {
  // The model isn't here: it's read from the latest bot on every call, so a
  // model switch applies to the next reply without dropping any sessions.
  // Connections are, along with a version that bumps when any app or server changes.
  return JSON.stringify({
    tools: bot.tools,
    approval: bot.approval,
    controlledTools: bot.controlledTools ?? [],
    skillIds: bot.skillIds ?? [],
    connections: bot.connections,
    connectionsVersion: bot.connections.length ? await connectionsVersion() : 0,
    mock: isMock(),
  });
}

/** A Browserbase cloud browser, reached over CDP. The session starts on the
 * bot's first browser action and is released when its controller closes. */
async function createBrowser(bot: Bot): Promise<MastraBrowser | undefined> {
  if (!bot.tools.browser) return undefined;
  const { AgentBrowser } = await import("@mastra/agent-browser");
  const model = isMock() ? undefined : await findModel(bot.model);
  return new AgentBrowser({
    cdpUrl: () => createSession(bot.id),
    scope: "shared",
    onLaunch: () => announceLiveView(bot.id),
    onClose: () => releaseSession(bot.id),
    // A screenshot comes back as an image, which text-only models can't read.
    excludeTools: model?.vision ? [] : ["browser_screenshot"],
  }) as unknown as MastraBrowser;
}

async function buildRuntime(bot: Bot): Promise<BotRuntime> {
  const holder = { bot };
  const memory = new Memory({ storage: state.storage, options: { lastMessages: 40 } });
  const skills = await listSkills();
  const loadedSkills = skills.filter((skill) => (bot.skillIds ?? []).includes(skill.id));
  const skillToolNames = new Set(loadedSkills.flatMap((skill) => skill.tools));
  const skillEnabledBot: Bot = {
    ...bot,
    tools: {
      ...bot.tools,
      webSearch: bot.tools.webSearch || skillToolNames.has("web_search"),
      codeMode: bot.tools.codeMode || skillToolNames.has("code_mode"),
      browser: bot.tools.browser || skillToolNames.has("browser"),
      memory: bot.tools.memory || skillToolNames.has("memory"),
    },
  };
  const builtIn = buildTools(skillEnabledBot);
  const connectors = await buildConnectorTools(bot, `bot-${bot.id}-${Date.now()}`);
  const skillCapabilities = loadedSkills.map((skill) =>
    `Loaded skill "${skill.name}": ${skill.description}\nInstructions: ${skill.instructions}\nOutput format: ${skill.outputFormat}`,
  );
  const capabilities = [...builtIn.capabilities, ...connectors.capabilities, ...skillCapabilities];
  const agent = new Agent({
    id: `bot-${bot.id}`,
    name: bot.name,
    instructions: () => systemPrompt(holder.bot, capabilities, builtIn.instructions),
    model: isMock() ? createMockModel(bot.name) : () => resolveModelConfiguration(holder.bot.model),
    tools: { ...connectors.tools, ...builtIn.tools },
    memory,
  });
  const browser = await createBrowser(skillEnabledBot);
  const controller = new AgentController({
    id: `controller-${bot.id}`,
    agent,
    storage: state.storage,
    modes: [{ id: "chat", name: "Chat", metadata: { default: true } }],
    browser,
    toolCategoryResolver: toolCategory,
    disableBuiltinTools: [
      "submit_plan",
      "task_write",
      "task_update",
      "task_complete",
      "task_check",
      "subagent",
      ...(bot.tools.askUser ? [] : (["ask_user"] as const)),
    ],
  });
  return { signature: await signatureOf(bot), holder, controller, ready: controller.init(), closeConnectors: connectors.close };
}

function isBotBusy(botId: string): boolean {
  for (const bots of state.running.values()) if (bots.has(botId)) return true;
  return false;
}

async function dropRuntime(botId: string): Promise<void> {
  const runtime = state.runtimes.get(botId);
  if (!runtime) return;
  state.runtimes.delete(botId);
  for (const k of [...state.sessions.keys()]) if (k.endsWith(`|${botId}`)) state.sessions.delete(k);
  await runtime.controller.destroy().catch(() => {});
  await runtime.closeConnectors().catch(() => {});
  await releaseSession(botId);
}

async function runtimeFor(bot: Bot): Promise<BotRuntime> {
  let runtime = state.runtimes.get(bot.id);
  if (runtime && runtime.signature !== (await signatureOf(bot)) && !isBotBusy(bot.id)) {
    await dropRuntime(bot.id);
    runtime = undefined;
  }
  if (!runtime) {
    runtime = await buildRuntime(bot);
    state.runtimes.set(bot.id, runtime);
  }
  runtime.holder.bot = bot;
  await runtime.ready;
  return runtime;
}

async function sessionFor(bot: Bot, conversationId: ConversationId): Promise<Session> {
  const runtime = await runtimeFor(bot);
  const generation = await conversationGeneration(conversationId);
  const threadId = `${conversationId}:${bot.id}:${generation}`;
  const k = key(conversationId, bot.id);
  const cached = state.sessions.get(k);
  if (cached && cached.thread.getId() === threadId) return cached;
  const session = await runtime.controller.createSession({ resourceId: OWNER_ID, scope: conversationId, threadId });
  await session.permissions.setForCategory({ category: "read", policy: "allow" });
  await session.permissions.setForCategory({ category: "edit", policy: "allow" });
  await session.permissions.setForCategory({ category: "other", policy: bot.approval === "full" ? "allow" : "ask" });
  // Connected apps and MCP servers act on real accounts: ask first unless the bot has full access.
  await session.permissions.setForCategory({ category: "mcp", policy: bot.approval === "full" ? "allow" : "ask" });
  await session.permissions.setForCategory({
    category: "execute",
    policy: bot.approval === "full" ? "allow" : "ask",
  });
  state.sessions.set(k, session);
  return session;
}

// ── running state ──────────────────────────────────────────────────────

function setRunning(conversationId: ConversationId, botId: string, on: boolean) {
  const bots = state.running.get(conversationId) ?? new Set<string>();
  if (on) bots.add(botId);
  else bots.delete(botId);
  if (bots.size) state.running.set(conversationId, bots);
  else state.running.delete(conversationId);
  publish({ type: "running", conversationId, botIds: [...bots] });
}

/** Changes whenever Stop is pressed in this conversation. */
export function stopEpochOf(conversationId: ConversationId): number {
  return state.stopEpoch.get(conversationId) ?? 0;
}

export function runningBots(conversationId: ConversationId): string[] {
  return [...(state.running.get(conversationId) ?? [])];
}

// ── folding controller events into one chat message per turn ────────────

class TurnFolder {
  readonly message: ChatMessage;
  private bot: Bot;
  private execution?: { runId: string; taskId: string };
  private textPart = new Map<string, number>();
  private reasoningPart = new Map<string, number>();
  private toolPart = new Map<string, number>();
  private input = 0;
  private output = 0;
  private controlledActions = 0;
  private resolveDone!: (m: ChatMessage) => void;
  readonly done = new Promise<ChatMessage>((r) => (this.resolveDone = r));
  finished = false;

  constructor(
    conversationId: ConversationId,
    bot: Bot,
    route?: RouteNote,
    execution?: { runId: string; taskId: string },
    roomRun?: { runId: string; taskId: string },
  ) {
    this.bot = bot;
    this.execution = execution;
    this.message = {
      id: randomUUID(),
      conversationId,
      role: "bot",
      botId: bot.id,
      roomRunId: roomRun?.runId,
      roomTaskId: roomRun?.taskId,
      createdAt: new Date().toISOString(),
      status: "streaming",
      parts: [],
      model: isMock() ? "mock" : bot.model,
      route,
    };
  }

  private emit(persist = false) {
    publish({ type: "message", message: this.message });
    if (persist) void saveMessage(this.message);
  }

  private streamInto(kind: "text" | "reasoning", sourceId: string, delta: string) {
    const index = kind === "text" ? this.textPart : this.reasoningPart;
    let i = index.get(sourceId);
    const last = this.message.parts.length - 1;
    // Start a new part when another part (a tool call) came in between.
    if (i === undefined || i !== last) {
      this.message.parts.push({ kind, text: "" });
      i = this.message.parts.length - 1;
      index.set(sourceId, i);
      this.emit();
    }
    const part = this.message.parts[i] as { text: string };
    part.text += delta;
    publish({ type: "delta", conversationId: this.message.conversationId, messageId: this.message.id, partIndex: i, kind, delta });
  }

  private tool(toolCallId: string): Extract<Part, { kind: "tool" }> | undefined {
    const i = this.toolPart.get(toolCallId);
    return i === undefined ? undefined : (this.message.parts[i] as Extract<Part, { kind: "tool" }>);
  }

  waitingOnPerson(): boolean {
    return this.message.parts.some(
      (p) => (p.kind === "tool" && p.status === "awaiting-approval") || (p.kind === "question" && p.answer === undefined),
    );
  }

  handle(event: AgentControllerEvent) {
    if (this.finished) return;
    switch (event.type) {
      case "message_update": {
        if (event.event.type === "text-delta") this.streamInto("text", event.id, event.event.delta);
        else if (event.event.type === "reasoning-delta") this.streamInto("reasoning", event.id, event.event.delta);
        break;
      }
      case "tool_start": {
        if (event.toolName === "ask_user" || this.toolPart.has(event.toolCallId)) break;
        const { label, detail } = toolLabel(event.toolName, event.args);
        this.message.parts.push({ kind: "tool", toolCallId: event.toolCallId, name: event.toolName, label, detail, status: "running" });
        this.toolPart.set(event.toolCallId, this.message.parts.length - 1);
        void writeAuditEvent({
          id: randomUUID(),
          type: "tool.started",
          createdAt: new Date().toISOString(),
          data: { botId: this.bot.id, conversationId: this.message.conversationId, toolName: event.toolName, args: redactSensitiveValue(event.args) },
        }).catch((error) => console.error("[audit]", error));
        this.emit(true);
        break;
      }
      case "tool_approval_required": {
        let part = this.tool(event.toolCallId);
        if (!part) {
          const { label, detail } = toolLabel(event.toolName, event.args);
          this.message.parts.push({ kind: "tool", toolCallId: event.toolCallId, name: event.toolName, label, detail, status: "awaiting-approval" });
          this.toolPart.set(event.toolCallId, this.message.parts.length - 1);
          part = this.tool(event.toolCallId);
        }
        part!.status = "awaiting-approval";
        part!.preview = redactSensitiveValue(event.args);
        const controlled = mayAutoApprove(
          this.bot.approval,
          this.bot.controlledTools ?? [],
          event.toolName,
          event.args,
          this.controlledActions,
        );
        if (controlled && this.bot.approval === "controlled") this.controlledActions += 1;
        void (async () => {
          const approval = await createApprovalRequest({
            botId: this.bot.id,
            conversationId: this.message.conversationId,
            runId: this.execution?.runId,
            taskId: this.execution?.taskId,
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            action: part!.label,
            preview: redactSensitiveValue(event.args),
          });
          const session = state.sessions.get(key(this.message.conversationId, this.bot.id));
          if (!session) throw new Error("Approval arrived after its session was closed.");
          if (controlled) {
            const resolvedAt = new Date().toISOString();
            const resolved = { ...approval, status: "approved" as const, resolution: "allow_once" as const, resolvedAt };
            if (!await transitionPendingApproval(resolved)) {
              await applyApprovalDecision(
                "reject",
                async () => {},
                async () => { await session.respondToToolApproval({ toolCallId: event.toolCallId, decision: "decline" }); },
              );
              return;
            }
            await writeAuditEvent({ id: randomUUID(), type: "approval.resolved", createdAt: resolvedAt, data: resolved });
            await applyApprovalDecision(
              "allow_once",
              async () => { await session.respondToToolApproval({ toolCallId: event.toolCallId, decision: "approve" }); },
              async () => { await session.respondToToolApproval({ toolCallId: event.toolCallId, decision: "decline" }); },
            );
          } else {
            const timeoutMs = Number(process.env.APPROVAL_TIMEOUT_MS) || 15 * 60 * 1000;
            setTimeout(async () => {
              const current = await getApprovalRequest(approval.id);
              if (current && current.status === "pending") {
                const resolvedAt = new Date().toISOString();
                const expired = { ...current, status: "expired" as const, resolvedAt };
                if (await transitionPendingApproval(expired)) {
                  await writeAuditEvent({ id: randomUUID(), type: "approval.expired", createdAt: resolvedAt, data: expired });
                  await expireApproval(this.message.conversationId, this.bot.id, event.toolCallId);
                }
              }
            }, timeoutMs);
          }
        })().catch((error) => console.error("[approval]", error));
        this.emit(true);
        break;
      }
      case "tool_suspended": {
        if (event.toolName !== "ask_user") break;
        const payload = (event.suspendPayload ?? {}) as { question?: string; options?: { label: string; description?: string }[] };
        this.message.parts.push({
          kind: "question",
          toolCallId: event.toolCallId,
          question: payload.question ?? String((event.args as { question?: string })?.question ?? "The bot has a question."),
          options: payload.options ?? [],
        });
        this.emit(true);
        break;
      }
      case "tool_end": {
        const part = this.tool(event.toolCallId);
        if (!part) break;
        part.status = event.denied ? "denied" : event.isError ? "error" : "done";
        part.preview = toolPreview(event.result);
        part.sources = toolSources(event.result);
        void writeAuditEvent({
          id: randomUUID(),
          type: event.denied ? "tool.denied" : event.isError ? "tool.failed" : "tool.completed",
          createdAt: new Date().toISOString(),
          data: { botId: this.bot.id, conversationId: this.message.conversationId, toolName: part.name, preview: part.preview },
        }).catch((error) => console.error("[audit]", error));
        this.emit(true);
        break;
      }
      case "usage_update": {
        const u = event.usage as { promptTokens?: number; completionTokens?: number };
        this.input += u.promptTokens ?? 0;
        this.output += u.completionTokens ?? 0;
        break;
      }
      case "error": {
        this.message.error = event.error?.message || "The model returned an error.";
        break;
      }
      case "agent_end": {
        if (event.reason === "suspended") {
          this.emit(true);
          break;
        }
        void this.finish(event.reason === "aborted" ? "stopped" : event.reason === "error" ? "error" : "done");
        break;
      }
    }
  }

  answer(toolCallId: string, answer: string) {
    const part = this.message.parts.find((p) => p.kind === "question" && p.toolCallId === toolCallId);
    if (part && part.kind === "question") part.answer = answer;
    this.emit(true);
  }

  async finish(status: ChatMessage["status"], error?: string) {
    if (this.finished) return;
    this.finished = true;
    if (error) this.message.error = error;
    if (this.message.error && status === "done" && !this.message.parts.some((p) => p.kind === "text" && p.text.trim())) {
      status = "error";
    }
    this.message.status = status;
    for (const p of this.message.parts) {
      if (p.kind === "tool" && (p.status === "running" || p.status === "awaiting-approval")) {
        p.status = status === "stopped" ? "denied" : "error";
      }
    }
    if (this.message.model !== "mock") {
      const model = await findModel(this.message.model ?? "");
      this.message.usage = { input: this.input, output: this.output, costUsd: costUsd(model, this.input, this.output) };
    } else {
      this.message.usage = { input: this.input, output: this.output, costUsd: null };
    }
    await saveMessage(this.message);
    publish({ type: "message", message: this.message });
    this.resolveDone(this.message);
  }
}

// ── public API ──────────────────────────────────────────────────────────

export interface TurnRequest {
  bot: Bot;
  conversationId: ConversationId;
  /** What the bot receives: the person's words, or a room's catch-up text. */
  content: string;
  route?: RouteNote;
  execution?: { runId: string; taskId: string };
  roomRun?: { runId: string; taskId: string };
}

/** Queue one turn for one bot in one conversation and resolve with its reply,
 * or null when Stop cancelled it before it started. */
export function runTurn(request: TurnRequest): Promise<ChatMessage | null> {
  const k = key(request.conversationId, request.bot.id);
  const epoch = state.stopEpoch.get(request.conversationId) ?? 0;
  const previous = state.chains.get(k) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(() => ((state.stopEpoch.get(request.conversationId) ?? 0) === epoch ? executeTurn(request) : null));
  state.chains.set(k, next);
  void next.finally(() => {
    if (state.chains.get(k) === next) state.chains.delete(k);
  });
  return next;
}

async function executeTurn({ bot, conversationId, content, route, execution, roomRun }: TurnRequest): Promise<ChatMessage> {
  const stored = await getBot(bot.id);
  const latest = stored ? { ...stored, model: bot.model !== stored.model ? bot.model : stored.model } : bot;

  // Autonomous skill identification: dynamically identify and load relevant skills for this task
  try {
    const { identifyRelevantSkills } = await import("./skills");
    const allSkills = await listSkills();
    const relevant = identifyRelevantSkills(content, allSkills);
    if (relevant.length) {
      const currentSkills = new Set(latest.skillIds ?? []);
      let changed = false;
      for (const skill of relevant) {
        if (!currentSkills.has(skill.id)) {
          currentSkills.add(skill.id);
          if (skill.tools.includes("web_search")) latest.tools.webSearch = true;
          if (skill.tools.includes("code_mode")) latest.tools.codeMode = true;
          if (skill.tools.includes("memory")) latest.tools.memory = true;
          if (skill.tools.includes("browser")) latest.tools.browser = true;
          changed = true;
        }
      }
      if (changed) {
        latest.skillIds = Array.from(currentSkills);
        await saveBot(latest);
      }
    }
  } catch {
    // non-fatal
  }

  const k = key(conversationId, latest.id);
  const folder = new TurnFolder(conversationId, latest, route, execution, roomRun);
  setRunning(conversationId, latest.id, true);
  state.folders.set(k, folder);
  await saveMessage(folder.message);
  publish({ type: "message", message: folder.message });

  let unsubscribe: (() => void) | undefined;
  try {
    const session = await sessionFor(latest, conversationId);
    unsubscribe = session.subscribe((event) => folder.handle(event));
    await session.sendMessage({ content });
    // The run settled. If no terminal event reached us and nothing waits on the
    // person, close the turn here so it never hangs as "streaming".
    if (!folder.finished && !folder.waitingOnPerson()) await folder.finish("done");
    return await folder.done;
  } catch (error) {
    await folder.finish("error", error instanceof Error ? error.message : String(error));
    return folder.message;
  } finally {
    unsubscribe?.();
    if (state.folders.get(k) === folder) state.folders.delete(k);
    setRunning(conversationId, latest.id, false);
  }
}

export async function respondToApproval(
  conversationId: ConversationId,
  botId: string,
  toolCallId: string,
  approve: boolean,
  always = false,
) {
  const session = state.sessions.get(key(conversationId, botId));
  const pending = (await listApprovalRequests()).find((request) =>
    request.conversationId === conversationId && request.botId === botId && request.toolCallId === toolCallId && request.status === "pending",
  );
  if (!pending) throw new Error("That approval request is no longer pending.");
  if (approve && !session) throw new Error("That request is no longer waiting. The bot may have restarted.");

  const resolution: "allow_once" | "allow_always" | "reject" = approve ? (always ? "allow_always" : "allow_once") : "reject";
  const resolvedAt = new Date().toISOString();
  const resolved = {
    ...pending,
    status: approve ? "approved" as const : "rejected" as const,
    resolution,
    resolvedAt,
  };
  if (!await transitionPendingApproval(resolved)) {
    throw new Error("That approval request was already resolved.");
  }
  try {
    await writeAuditEvent({ id: randomUUID(), type: "approval.resolved", createdAt: resolvedAt, data: resolved });
  } catch (error) {
    console.error("[audit]", error);
  }

  let resetAfterDecision = false;
  if (always && approve) {
    const bot = await getBot(botId);
    if (bot) {
      const controlled = new Set(bot.controlledTools ?? []);
      controlled.add(pending.toolName);
      bot.controlledTools = Array.from(controlled);
      if (bot.approval === "ask") bot.approval = "controlled";
      await saveBot(bot);
      resetAfterDecision = true;
    }
  }

  await applyApprovalDecision(
    resolution,
    async () => { await session!.respondToToolApproval({ toolCallId, decision: "approve" }); },
    async () => { await session?.respondToToolApproval({ toolCallId, decision: "decline" }); },
  );
  if (resetAfterDecision) await resetBot(botId);
}

export async function expireApproval(conversationId: ConversationId, botId: string, toolCallId: string) {
  const session = state.sessions.get(key(conversationId, botId));
  if (session) {
    try {
      await applyApprovalDecision(
        "expired",
        async () => {},
        async () => { await session.respondToToolApproval({ toolCallId, decision: "decline" }); },
      );
    } catch {
      // ignore
    }
  }
  const folder = state.folders.get(key(conversationId, botId));
  if (folder) {
    const part = folder.message.parts.find((p) => p.kind === "tool" && p.toolCallId === toolCallId);
    if (part && part.kind === "tool") {
      part.status = "denied";
      part.detail = "Approval request expired.";
    }
    if (!folder.waitingOnPerson()) {
      await folder.finish("done");
    }
  }
}

export async function answerQuestion(conversationId: ConversationId, botId: string, toolCallId: string, answer: string) {
  const k = key(conversationId, botId);
  const session = state.sessions.get(k);
  if (!session) throw new Error("That question is no longer waiting. The bot may have restarted.");
  state.folders.get(k)?.answer(toolCallId, answer);
  await session.respondToToolSuspension({ toolCallId, resumeData: answer });
}

export async function stopConversation(conversationId: ConversationId) {
  state.stopEpoch.set(conversationId, (state.stopEpoch.get(conversationId) ?? 0) + 1);
  const pendingApprovals = (await listApprovalRequests()).filter(
    (request) => request.conversationId === conversationId && request.status === "pending",
  );
  for (const approval of pendingApprovals) {
    const resolvedAt = new Date().toISOString();
    const cancelled = { ...approval, status: "cancelled" as const, resolution: "reject" as const, resolvedAt };
    if (!await transitionPendingApproval(cancelled)) continue;
    try {
      await writeAuditEvent({ id: randomUUID(), type: "approval.cancelled", createdAt: resolvedAt, data: cancelled });
    } catch (error) {
      console.error("[audit]", error);
    }
    const session = state.sessions.get(key(conversationId, approval.botId));
    const toolCallId = approval.toolCallId;
    if (session && toolCallId) {
      try {
        await applyApprovalDecision(
          "cancelled",
          async () => {},
          async () => { await session.respondToToolApproval({ toolCallId, decision: "decline" }); },
        );
      } catch (error) {
        console.error("[approval-cancel]", error);
      }
    }
  }
  for (const [k, session] of state.sessions) {
    if (!k.startsWith(`${conversationId}|`)) continue;
    const folder = state.folders.get(k);
    try {
      session.abort();
    } catch {
      // nothing running
    }
    // A run parked on an approval or question has no live stream to abort.
    if (folder && !folder.finished) await folder.finish("stopped");
  }
}

/** Forget a bot's controller, e.g. after it's deleted or its settings change. */
export async function resetBot(botId: string) {
  if (!isBotBusy(botId)) await dropRuntime(botId);
}

/** Instantly propagate newly activated skills/tools to the active bot runtime so tools take effect in the current active turn. */
export function updateActiveBotRuntime(bot: Bot): void {
  const rt = state.runtimes.get(bot.id);
  if (rt) {
    rt.holder.bot = bot;
  }
}

/** Drop cached sessions so the next turn starts a fresh model-side thread. */
export function forgetConversation(conversationId: ConversationId) {
  for (const k of [...state.sessions.keys()]) if (k.startsWith(`${conversationId}|`)) state.sessions.delete(k);
}
