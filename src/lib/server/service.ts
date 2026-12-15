// What the API routes call. Keeps validation and side effects in one place.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Bot, BotInput, ChatMessage, ConversationId, ConversationSummary, Room, RoomInput } from "@/lib/shared/types";
import { DATA_DIR } from "./config";
import { InputError } from "./errors";
import * as store from "./db";
import { publish } from "./bus";
import { DEFAULT_MODEL } from "./models";
import { deleteWorkspace, writeMemory } from "./memory-files";
import { forgetConversation, resetBot, runTurn, runningBots, stopConversation } from "./runtime";
import { messagePreview } from "@/lib/shared/preview";
import { createRoomRun, recoverInterruptedRoomRuns, roomConversationId, runRoom } from "./rooms";
import { seedSkills } from "./skills";
import { startWorkflowScheduler } from "./workflows";
import { recoverInterruptedExecutions } from "./execution";
import { planAndExecute, shouldCreateChatExecution } from "./chief-of-staff";
import { MAX_ROOM_MEMBERS } from "./execution-policy";
import { cancelPendingApprovalsAfterRestart } from "./approvals";

export { InputError };

// ── seeding and restart cleanup (once per process) ──────────────────────

const g = globalThis as unknown as { __opencrewbotBoot?: Promise<void> };

export function boot(): Promise<void> {
  g.__opencrewbotBoot ??= (async () => {
    await sweepInterrupted();
    await cancelPendingApprovalsAfterRestart();
    await seed();
    await seedSkills();
    await recoverInterruptedRoomRuns();
    await recoverInterruptedExecutions();
    startWorkflowScheduler();
  })();
  return g.__opencrewbotBoot;
}

/** A turn that was streaming when the server stopped can't resume. Say so. */
async function sweepInterrupted() {
  const client = await store.db();
  const rows = await client.execute(`SELECT data FROM messages WHERE data LIKE '%"status":"streaming"%'`);
  for (const r of rows.rows) {
    const m = JSON.parse(String(r.data)) as ChatMessage;
    if (m.status !== "streaming") continue;
    m.status = "stopped";
    m.error = "Interrupted by a server restart.";
    for (const p of m.parts) if (p.kind === "tool" && (p.status === "running" || p.status === "awaiting-approval")) p.status = "denied";
    await store.saveMessage(m);
  }
}

const SEED_MARKER = join(DATA_DIR, ".seeded");

async function seed() {
  const hasSeedMarker = existsSync(SEED_MARKER);
  const tools = { webSearch: true, memory: true, codeMode: false, browser: false, askUser: true };
  let existing = await store.listBots();
  for (const bot of existing) {
    if (!bot.model.startsWith("huggingface:") && !bot.model.startsWith("groq:") && bot.model !== "mock") {
      await store.saveBot({ ...bot, model: DEFAULT_MODEL });
    }
  }
  let scout = existing.find((bot) => bot.name === "Scout");
  let quill = existing.find((bot) => bot.name === "Quill");
  let atlas = existing.find((bot) => bot.name === "Atlas");
  if (!hasSeedMarker) {
    scout = await createBot({
      name: "Scout", title: "Research", description: "Finds things out on the web and comes back with sourced answers.",
      instructions: "Research before answering anything time-sensitive. Search, read the best two or three sources, then answer with the URLs you used. Say plainly when sources disagree or you couldn't verify something.",
      emoji: "🔭", color: "#2f7df6", model: DEFAULT_MODEL, tools: { ...tools, codeMode: true }, approval: "ask", pinned: true,
    });
    quill = await createBot({
      name: "Quill", title: "Writing", description: "Turns notes and research into clear posts, docs and emails.",
      instructions: "Write in plain, specific language. Match the person's voice once you know it, and keep their style preferences in memory. Offer one tight draft, not three options.",
      emoji: "✒️", color: "#e0663d", model: DEFAULT_MODEL, tools: { ...tools, webSearch: false }, approval: "ask", pinned: false,
    });
    atlas = await createBot({
      name: "Atlas", title: "Planning", description: "Breaks goals into steps, keeps track of decisions, and pulls in teammates.",
      instructions: "Turn vague goals into a short, ordered plan with owners. Keep decisions and open questions in memory. In rooms, hand research to @scout and drafting to @quill.",
      emoji: "🧭", color: "#1f9d6b", model: DEFAULT_MODEL, tools, approval: "ask", pinned: false,
    });
  }

  existing = await store.listBots();
  scout ??= existing.find((bot) => bot.title === "Research");
  quill ??= existing.find((bot) => bot.title === "Writing");
  atlas ??= existing.find((bot) => bot.title === "Planning");
  const defaults = [
    { name: "Nova", title: "Data Analysis", description: "Analyses datasets and calculates business insights.", instructions: "State assumptions, show calculations and distinguish correlation from causation.", emoji: "📊", color: "#8b5cf6", tools: { ...tools, codeMode: true } },
    { name: "Forge", title: "Development", description: "Reviews repositories and proposes implementation plans.", instructions: "Inspect evidence, identify high-confidence defects and produce prioritized, surgical fixes.", emoji: "🛠️", color: "#14b8a6", tools: { ...tools, codeMode: true } },
    { name: "Pulse", title: "Marketing", description: "Creates audience-led campaigns and content plans.", instructions: "Ground campaign ideas in audience concerns, positioning and measurable calls to action.", emoji: "📣", color: "#ec4899", tools: { ...tools, webSearch: false } },
    { name: "Ledger", title: "Financial Analysis", description: "Builds assumptions and evaluates financial scenarios.", instructions: "Show calculations, state uncertainty and recommend decisions with explicit risks.", emoji: "📈", color: "#eab308", tools: { ...tools, codeMode: true } },
    { name: "Sage", title: "Sales Operations", description: "Qualifies leads and improves sales processes.", instructions: "Segment evidence, identify conversion bottlenecks and recommend measurable next actions.", emoji: "🎯", color: "#ef4444", tools: { ...tools, webSearch: true } },
  ];
  for (const definition of defaults) {
    if (!existing.some((bot) => bot.name === definition.name)) {
      await createBot({
        ...definition,
        model: DEFAULT_MODEL,
        approval: "ask",
        pinned: false,
      });
    }
  }

  existing = await store.listBots();
  const findByTitle = (title: string) => existing.find((bot) => bot.title === title);
  if (!hasSeedMarker) {
    await createRoom({ name: "Studio", topic: "Content and launches", emoji: "🎬", memberIds: [atlas?.id, scout?.id, quill?.id].filter((id): id is string => Boolean(id)), leadId: atlas?.id ?? null, responder: "auto", pinned: true });
  }
  const rooms = await store.listRooms();
  const nova = findByTitle("Data Analysis");
  const forge = findByTitle("Development");
  const pulse = findByTitle("Marketing");
  const ledger = findByTitle("Financial Analysis");
  const sage = findByTitle("Sales Operations");
  const roomDefaults = [
    { name: "Research Desk", topic: "Evidence and competitive intelligence", emoji: "🔎", memberIds: [scout?.id, nova?.id, atlas?.id].filter((id): id is string => Boolean(id)), leadId: scout?.id ?? null },
    { name: "Delivery Room", topic: "Technical planning and implementation", emoji: "⚙️", memberIds: [atlas?.id, forge?.id, ledger?.id].filter((id): id is string => Boolean(id)), leadId: forge?.id ?? null },
    { name: "Growth Room", topic: "Marketing, sales and revenue", emoji: "🚀", memberIds: [pulse?.id, sage?.id, ledger?.id, quill?.id].filter((id): id is string => Boolean(id)), leadId: pulse?.id ?? null },
  ];
  for (const definition of roomDefaults) {
    if (!rooms.some((room) => room.name === definition.name)) {
      await createRoom({ ...definition, responder: "everyone", pinned: false });
    }
  }
  if (!hasSeedMarker) writeFileSync(SEED_MARKER, new Date().toISOString());
}

// ── bots ────────────────────────────────────────────────────────────────

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "bot";
}

async function uniqueHandle(wanted: string, exceptId?: string): Promise<string> {
  const taken = new Set((await store.listBots()).filter((b) => b.id !== exceptId).map((b) => b.handle));
  const base = slug(wanted);
  let handle = base;
  for (let n = 2; taken.has(handle) || ["everyone", "all"].includes(handle); n++) handle = `${base}${n}`;
  return handle;
}

function validateBot(input: Partial<BotInput>) {
  if (input.name !== undefined && !input.name.trim()) throw new InputError("A bot needs a name.");
  if (input.name && input.name.length > 40) throw new InputError("Keep the name under 40 characters.");
  if (input.instructions && input.instructions.length > 8000) throw new InputError("Instructions are limited to 8,000 characters.");
}

export async function createBot(input: BotInput): Promise<Bot> {
  validateBot(input);
  const bot: Bot = {
    ...input,
    id: randomUUID().slice(0, 8),
    name: input.name.trim(),
    connections: input.connections ?? [],
    handle: await uniqueHandle(input.handle || input.name),
    createdAt: new Date().toISOString(),
  };
  await store.saveBot(bot);
  writeMemory(bot.id, `# ${bot.name}'s memory\n\n`);
  publish({ type: "bots-changed" });
  return bot;
}

export async function updateBot(id: string, patch: Partial<BotInput>): Promise<Bot> {
  const bot = await store.getBot(id);
  if (!bot) throw new InputError("That bot doesn't exist.");
  validateBot(patch);
  const next: Bot = {
    ...bot,
    ...patch,
    id: bot.id,
    createdAt: bot.createdAt,
    tools: { ...bot.tools, ...(patch.tools ?? {}) },
    handle: patch.handle !== undefined || patch.name !== undefined ? await uniqueHandle(patch.handle || patch.name || bot.handle, id) : bot.handle,
  };
  await store.saveBot(next);
  await resetBot(id);
  publish({ type: "bots-changed" });
  return next;
}

export async function deleteBot(id: string): Promise<void> {
  await stopConversation(`dm:${id}`);
  await resetBot(id);
  await store.deleteBotRow(id);
  await store.clearMessages(`dm:${id}`);
  for (const room of await store.listRooms()) {
    if (!room.memberIds.includes(id)) continue;
    const memberIds = room.memberIds.filter((m) => m !== id);
    await store.saveRoom({ ...room, memberIds, leadId: room.leadId === id ? (memberIds[0] ?? null) : room.leadId });
  }
  deleteWorkspace(id);
  publish({ type: "bots-changed" });
  publish({ type: "rooms-changed" });
}

// ── rooms ───────────────────────────────────────────────────────────────

async function cleanRoomInput<T extends Partial<RoomInput>>(input: T): Promise<T> {
  if (input.name !== undefined && !input.name.trim()) throw new InputError("A room needs a name.");
  if (input.memberIds) {
    const known = new Set((await store.listBots()).map((b) => b.id));
    input.memberIds = [...new Set(input.memberIds)].filter((id) => known.has(id));
    if (input.memberIds.length > MAX_ROOM_MEMBERS) throw new InputError(`A room can have at most ${MAX_ROOM_MEMBERS} agents.`);
  }
  return input;
}

export async function createRoom(input: RoomInput): Promise<Room> {
  const clean = await cleanRoomInput(input);
  const room: Room = {
    ...clean,
    id: randomUUID().slice(0, 8),
    name: clean.name.trim(),
    leadId: clean.leadId && clean.memberIds.includes(clean.leadId) ? clean.leadId : (clean.memberIds[0] ?? null),
    createdAt: new Date().toISOString(),
  };
  await store.saveRoom(room);
  publish({ type: "rooms-changed" });
  return room;
}

export async function updateRoom(id: string, patch: Partial<RoomInput>): Promise<Room> {
  const room = await store.getRoom(id);
  if (!room) throw new InputError("That room doesn't exist.");
  const clean = await cleanRoomInput(patch);
  const next: Room = { ...room, ...clean, id: room.id, createdAt: room.createdAt };
  if (!next.leadId || !next.memberIds.includes(next.leadId)) next.leadId = next.memberIds[0] ?? null;
  await store.saveRoom(next);
  publish({ type: "rooms-changed" });
  return next;
}

export async function deleteRoom(id: string): Promise<void> {
  const conversationId = roomConversationId(id);
  await stopConversation(conversationId);
  await store.deleteRoomRow(id);
  await store.clearMessages(conversationId);
  publish({ type: "rooms-changed" });
}

// ── conversations ───────────────────────────────────────────────────────

function parseConversation(conversationId: ConversationId): { kind: "dm" | "room"; id: string } {
  const [kind, id] = conversationId.split(":");
  if ((kind !== "dm" && kind !== "room") || !id) throw new InputError("Unknown conversation.");
  return { kind, id };
}

export async function sendMessage(conversationId: ConversationId, text: string): Promise<ChatMessage> {
  const content = text.trim();
  if (!content) throw new InputError("Type a message first.");
  if (content.length > 20000) throw new InputError("Messages are limited to 20,000 characters.");
  const { kind, id } = parseConversation(conversationId);

  const bot = kind === "dm" ? await store.getBot(id) : null;
  const room = kind === "room" ? await store.getRoom(id) : null;
  if (kind === "dm" && !bot) throw new InputError("That bot doesn't exist.");
  if (kind === "room" && !room) throw new InputError("That room doesn't exist.");
  if (room && room.memberIds.length === 0) throw new InputError("Add at least one bot to this room first.");

  const message: ChatMessage = {
    id: randomUUID(),
    conversationId,
    role: "user",
    createdAt: new Date().toISOString(),
    status: "done",
    parts: [{ kind: "text", text: content }],
  };

  if (await shouldCreateChatExecution(content)) {
    const { execution, tasks } = await planAndExecute({ instruction: content });
    const bots = await store.listBots();
    const botNames = new Map(bots.map((item) => [item.id, item.name]));
    const taskTitles = new Map(tasks.map((task) => [task.key, task.title]));
    const planText = [
      `## Execution plan: ${execution.name}`,
      `Execution ID: \`${execution.id}\``,
      ...tasks.map((task, index) => {
        const taskDependencies = task.dependencies ?? [];
        const dependencies = taskDependencies.length
          ? ` · Depends on: ${taskDependencies.map((key) => taskTitles.get(key) ?? key).join(", ")}`
          : "";
        return `${index + 1}. **${task.title}** — ${botNames.get(task.assignedBotId) ?? task.assignedBotId}${dependencies}`;
      }),
      "",
      "The plan is waiting for you to start it. Agent tool approvals will follow each agent's configured policy.",
    ].join("\n");
    const notice: ChatMessage = {
      id: randomUUID(),
      conversationId,
      role: "notice",
      executionId: execution.id,
      createdAt: new Date().toISOString(),
      status: "done",
      parts: [{ kind: "text", text: planText }],
    };
    await store.saveMessage(message);
    await store.saveMessage(notice);
    await store.markRead(conversationId);
    publish({ type: "message", message });
    publish({ type: "message", message: notice });
    return message;
  }

  await store.saveMessage(message);
  await store.markRead(conversationId);
  publish({ type: "message", message });

  // The reply streams over SSE; the request returns as soon as it's queued.
  if (bot) void runTurn({ bot, conversationId, content }).catch(() => {});
  if (room) {
    await createRoomRun(room.id, message.id);
    void runRoom(room, message).catch(() => {});
  }
  return message;
}

export async function clearConversation(conversationId: ConversationId): Promise<void> {
  parseConversation(conversationId);
  await stopConversation(conversationId);
  await store.clearMessages(conversationId);
  await store.bumpGeneration(conversationId);
  forgetConversation(conversationId);
}

export async function summaries(): Promise<ConversationSummary[]> {
  const [bots, rooms, last, unread] = await Promise.all([store.listBots(), store.listRooms(), store.lastMessages(), store.unreadCounts()]);
  const names = new Map(bots.map((b) => [b.id, b.name]));
  const ids = [...bots.map((b) => `dm:${b.id}`), ...rooms.map((r) => roomConversationId(r.id))];
  return ids.map((id) => {
    const m = last.get(id);
    return {
      id,
      running: runningBots(id),
      unread: unread.get(id) ?? 0,
      lastMessage: m
        ? {
            text: messagePreview(m),
            createdAt: m.createdAt,
            author: m.role === "user" ? "You" : (names.get(m.botId ?? "") ?? "Bot"),
          }
        : undefined,
    };
  });
}
