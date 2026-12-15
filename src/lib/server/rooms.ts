// Group rooms: decide who answers, give each bot the part of the room it
// hasn't seen, and let a bot hand off to a teammate by @mentioning them.
import { randomUUID } from "node:crypto";
import type { Bot, ChatMessage, CollaborationEventType, Room, RoomRun, RoomRunTask, RouteNote } from "@/lib/shared/types";
import { getRoom, getRoomRun, listBots, listMessages, listCollaborationRecords, listRecoverableRoomRuns, saveCollaborationRecord, saveRoomRun } from "./db";
import { pickResponders } from "./jev";
import { runTurn, stopEpochOf } from "./runtime";
import { readSharedMemory } from "./memory-files";
import { canScheduleRoomFollowUp, classifyRoomRequest, enqueueRoomTask, isChallengeContent, MAX_ROOM_MEMBERS, parseReviewFindings, recoverInterruptedRoomRun, type StructuredReviewFindings } from "./execution-policy";

export { isChallengeContent, parseReviewFindings, type StructuredReviewFindings };

const activeRoomRuns = new Set<string>();

export function roomConversationId(roomId: string) {
  return `room:${roomId}`;
}

export function messageText(message: ChatMessage): string {
  return message.parts
    .filter((p) => p.kind === "text")
    .map((p) => (p as { text: string }).text)
    .join("\n")
    .trim();
}

async function recordCollaboration(
  room: Room,
  fromBotId: string,
  type: CollaborationEventType,
  content: string,
  toBotId?: string,
  status: "open" | "resolved" = "resolved",
  recordId?: string,
  runId?: string,
) {
  const createdAt = new Date().toISOString();
  await saveCollaborationRecord({
    id: recordId ?? randomUUID(),
    roomId: room.id,
    runId,
    fromBotId,
    toBotId,
    type,
    content,
    status,
    createdAt,
    resolvedAt: status === "resolved" ? createdAt : undefined,
  });
}

async function persistRoomRun(run: RoomRun) {
  run.updatedAt = new Date().toISOString();
  await saveRoomRun(run);
}

function enqueueTask(run: RoomRun, botId: string, kind: RoomRunTask["kind"], depth: number, route?: RouteNote): boolean {
  return enqueueRoomTask(run, { id: `${kind}:${botId}`, botId, kind, depth, status: "pending" }, route);
}

export async function createRoomRun(roomId: string, userMessageId: string): Promise<RoomRun> {
  const existing = await getRoomRun(userMessageId);
  if (existing) return existing;
  const now = new Date().toISOString();
  const run: RoomRun = {
    id: userMessageId,
    roomId,
    userMessageId,
    status: "queued",
    tasks: [],
    createdAt: now,
    updatedAt: now,
  };
  await saveRoomRun(run);
  return run;
}

export async function recoverInterruptedRoomRuns(): Promise<void> {
  for (const run of await listRecoverableRoomRuns()) {
    const recovered = recoverInterruptedRoomRun(run);
    if (!recovered) continue;
    await saveRoomRun(recovered);
    void resumeRoomRun(recovered.id).catch((error) => console.error(`[room-recovery:${recovered.id}]`, error));
  }
}

function mentionsIn(text: string, members: Bot[]): Bot[] {
  const handles = new Set([...text.matchAll(/@([a-z0-9_-]+)/gi)].map((m) => m[1].toLowerCase()));
  return members.filter((b) => handles.has(b.handle) || handles.has(b.name.toLowerCase()));
}

function authorName(message: ChatMessage, bots: Map<string, Bot>): string {
  if (message.role === "user") return "Person";
  return bots.get(message.botId ?? "")?.name ?? "A former member";
}

export async function executeReviewerAudit(
  room: Room,
  reviewer: Bot,
  members: Bot[],
  summary: string,
  conversationId: string,
  roomRun?: { runId: string; taskId: string },
): Promise<{ reviewMessage: ChatMessage | null; findings: StructuredReviewFindings | null }> {
  const reviewPrompt = [
    `[EXPLICIT REVIEW STEP: EVIDENCE AUDIT in "${room.name}"]`,
    `You are the designated reviewer (${reviewer.name}, @${reviewer.handle}). Your responsibility is a rigorous audit of the evidence, assumptions, calculations, and claims produced by your teammates.`,
    "Do NOT produce superficial praise. Actively verify claims against evidence, detect any unsupported numbers, unverified statements, or internal contradictions.",
    "You MUST format your findings as structured JSON inside ```json ... ```:",
    JSON.stringify(
      {
        verdict: "inconclusive",
        targetBotHandle: "none",
        claimsAudited: [],
        evidenceAssessment: "Explain what evidence could or could not be checked.",
        materialDefects: [],
        recommendations: "State any next steps needed to resolve uncertainty.",
        confidence: 0,
      },
      null,
      2,
    ),
    "Choose exactly one verdict based on the evidence; do not copy the example verdict. Use verified only when you audited specific claims and found no material defects. Use challenge when you found a material defect. Use inconclusive when the available evidence cannot establish either result.",
    "Follow the JSON block with your plain text teammate commentary explaining your audit.",
    `Contributions under audit:\n${summary}`,
  ].join("\n\n");

  const reviewMessage = await runTurn({
    bot: reviewer,
    conversationId,
    content: reviewPrompt,
    route: { by: "handoff" },
    roomRun,
  });

  if (!reviewMessage || reviewMessage.status !== "done") {
    return { reviewMessage, findings: null };
  }

  const findings = parseReviewFindings(messageText(reviewMessage), members);
  return { reviewMessage, findings };
}

/** Everything in the room since this bot last spoke (at most the last 30 lines). */
function catchUp(history: ChatMessage[], bot: Bot, bots: Map<string, Bot>): string[] {
  let start = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].botId === bot.id && history[i].role === "bot") {
      start = i + 1;
      break;
    }
  }
  return history
    .slice(start)
    .filter((m) => m.role !== "notice" && m.status === "done")
    .slice(-30)
    .map((m) => `${authorName(m, bots)}: ${messageText(m) || "(no text)"}`);
}

function roomPrompt(
  room: Room,
  bot: Bot,
  members: Bot[],
  lines: string[],
  kind: RoomRunTask["kind"],
  collaboration: string,
): string {
  const roster = members
    .map((b) => `- ${b.name} (@${b.handle})${b.title ? `, ${b.title}` : ""}${b.id === bot.id ? " (you)" : ""}`)
    .join("\n");
  const sharedMemory = readSharedMemory("room", room.id).trim();
  return [
    `[Group room "${room.name}"${room.topic ? `, topic: ${room.topic}` : ""}]`,
    `Members:\n${roster}`,
    sharedMemory ? `Shared room memory:\n${sharedMemory.slice(0, 16 * 1024)}` : "",
    collaboration ? `Structured collaboration records:\n${collaboration}` : "",
    `New in the room since your last message:\n${lines.join("\n") || "(nothing new)"}`,
    "---",
    kind === "question"
      ? `Answer the open question addressed to you as ${bot.name}. Be direct, and state uncertainty when needed.`
      : kind === "verification"
        ? `Verify the requested claims as ${bot.name}. Return JSON in a fenced block with verdict (verified or challenge), targetBotHandle, claimsAudited, evidenceAssessment, materialDefects, and confidence. Do not claim verification without evidence.`
        : kind === "correction"
          ? `Address the open challenge to your earlier contribution as ${bot.name}. Correct it or explain with evidence why it stands.`
          : kind === "handoff"
            ? `A teammate @mentioned you. Do the part they asked of you, as ${bot.name}.`
            : `Reply to the latest message as ${bot.name}.`,
    "Add only your part; don't repeat what teammates already said. To hand something to a teammate, @mention their handle. Ask a teammate a direct question with @handle and a question mark. Request verification by @mentioning the verifier and explicitly asking them to verify or fact-check.",
  ].join("\n\n");
}

async function decideResponders(room: Room, members: Bot[], text: string, history: ChatMessage[], bots: Map<string, Bot>) {
  const lead = members.find((b) => b.id === room.leadId) ?? members[0];
  if (/@(everyone|all)\b/i.test(text) || room.responder === "everyone") {
    return { bots: members, route: { by: "everyone" } as RouteNote };
  }
  const mentioned = mentionsIn(text, members);
  if (mentioned.length) return { bots: mentioned, route: { by: "mention" } as RouteNote };
  if (room.responder === "auto") {
    const lines = history.slice(-9, -1).map((m) => `${authorName(m, bots)}: ${messageText(m).slice(0, 300)}`);
    const pick = await pickResponders(room, members, lines, text);
    if (pick) {
      return {
        bots: members.filter((b) => pick.botIds.includes(b.id)),
        route: { by: "jev", confidence: pick.confidence } as RouteNote,
      };
    }
  }
  return { bots: lead ? [lead] : [], route: { by: "lead" } as RouteNote };
}

async function resolveRequests(roomId: string, runId: string, botId: string, types: CollaborationEventType[], response: string) {
  const now = new Date().toISOString();
  for (const record of await listCollaborationRecords(roomId, 100)) {
    if (record.status !== "open" || record.runId !== runId || record.toBotId !== botId || !types.includes(record.type)) continue;
    await saveCollaborationRecord({ ...record, status: "resolved", response, resolvedAt: now });
  }
}

async function enqueueFollowUps(run: RoomRun, room: Room, from: Bot, text: string, members: Bot[], depth: number) {
  const mentioned = mentionsIn(text, members).filter((bot) => bot.id !== from.id);
  if (!mentioned.length) return;
  const request = classifyRoomRequest(text);
  for (const target of mentioned) {
    if (request === "verification") {
      if (enqueueTask(run, target.id, "verification", depth + 1)) {
        await recordCollaboration(room, from.id, "verification_request", text, target.id, "open", `${run.id}:${from.id}:verification_request:${target.id}`, run.id);
      }
    } else if (request === "question") {
      if (enqueueTask(run, target.id, "question", depth + 1)) {
        await recordCollaboration(room, from.id, "question", text, target.id, "open", `${run.id}:${from.id}:question:${target.id}`, run.id);
      }
    } else {
      if (enqueueTask(run, target.id, "handoff", depth + 1)) {
        await recordCollaboration(room, from.id, "handoff", text, target.id, "resolved", `${run.id}:${from.id}:handoff:${target.id}`, run.id);
      }
    }
  }
}

async function taskResult(
  run: RoomRun,
  task: RoomRunTask,
  room: Room,
  members: Bot[],
  bots: Map<string, Bot>,
  conversationId: string,
): Promise<{ reply: ChatMessage | null; findings?: StructuredReviewFindings | null }> {
  const history = await listMessages(conversationId, 500);
  const cached = history.find((message) =>
    message.roomRunId === run.id && message.roomTaskId === task.id && message.status === "done",
  );
  if (cached) {
    return {
      reply: cached,
      findings: task.kind === "review" || task.kind === "verification"
        ? parseReviewFindings(messageText(cached), members)
        : undefined,
    };
  }

  const bot = bots.get(task.botId);
  if (!bot) return { reply: null };
  const records = (await listCollaborationRecords(room.id, 30))
    .map((record) => `[${record.type} · ${record.status}] ${record.fromBotId}${record.toBotId ? ` -> ${record.toBotId}` : ""}: ${record.content}${record.response ? `\nResponse: ${record.response}` : ""}`)
    .join("\n");

  if (task.kind === "review") {
    const summary = history
      .filter((message) => message.roomRunId === run.id && message.role === "bot" && message.status === "done" && message.botId !== bot.id)
      .map((message) => `${authorName(message, bots)} (@${bots.get(message.botId ?? "")?.handle ?? "agent"}):\n${messageText(message)}`)
      .join("\n\n");
    if (!summary.trim()) return { reply: null, findings: null };
    const audit = await executeReviewerAudit(room, bot, members, summary, conversationId, { runId: run.id, taskId: task.id });
    return { reply: audit.reviewMessage, findings: audit.findings };
  }

  const prompt = roomPrompt(
    room,
    bot,
    members,
    catchUp(history, bot, bots),
    task.kind,
    records,
  );
  const route: RouteNote = task.route ?? (task.kind === "response" ? { by: "lead" } : { by: "handoff" });
  const reply = await runTurn({
    bot,
    conversationId,
    content: prompt,
    route,
    roomRun: { runId: run.id, taskId: task.id },
  });
  return {
    reply,
    findings: task.kind === "verification" && reply?.status === "done"
      ? parseReviewFindings(messageText(reply), members)
      : undefined,
  };
}

async function recordTaskResult(
  run: RoomRun,
  task: RoomRunTask,
  result: { reply: ChatMessage | null; findings?: StructuredReviewFindings | null },
  room: Room,
  members: Bot[],
  bots: Map<string, Bot>,
) {
  const reply = result.reply;
  if (!reply || reply.status !== "done") return;
  const text = messageText(reply);
  const from = bots.get(task.botId);
  if (!from) return;

  if (task.kind === "review" || task.kind === "verification") {
    const findings = result.findings;
    if (!findings || findings.verdict === "inconclusive") {
      await recordCollaboration(room, from.id, "review", "[Review Inconclusive] Valid structured evidence findings were not returned.", undefined, "resolved", `${run.id}:${task.id}:review`, run.id);
      return;
    }
    const targetBotId = findings.targetBotId || members.find((member) => member.id !== from.id)?.id;
    if (task.kind === "verification") {
      await resolveRequests(room.id, run.id, from.id, ["verification_request"], text);
      await recordCollaboration(
        room,
        from.id,
        "verification",
        `[${findings.verdict === "verified" ? "Evidence Verified" : "Evidence Challenge"}] ${findings.claimsAudited.join(", ") || "Claims reviewed"}. ${findings.evidenceAssessment}`,
        targetBotId,
        "resolved",
        `${run.id}:${task.id}:verification`,
        run.id,
      );
    }
    if (findings.verdict === "challenge") {
      const detail = findings.materialDefects.length ? findings.materialDefects.join("; ") : findings.evidenceAssessment;
      await recordCollaboration(room, from.id, "challenge", `[Evidence Challenge] ${detail}`, targetBotId, "open", `${run.id}:${task.id}:challenge`, run.id);
      if (targetBotId && targetBotId !== from.id && canScheduleRoomFollowUp(task.depth)) {
        enqueueTask(run, targetBotId, "correction", task.depth + 1);
      }
    } else if (task.kind === "review") {
      await recordCollaboration(
        room,
        from.id,
        "verification",
        `[Evidence Verified] Claims audited: ${findings.claimsAudited.join(", ") || "All contributions verified"}. ${findings.evidenceAssessment}`,
        targetBotId,
        "resolved",
        `${run.id}:${task.id}:verification`,
        run.id,
      );
    }
    return;
  }

  const challenge = isChallengeContent(text);
  const target = mentionsIn(text, members).find((member) => member.id !== from.id);
  if (challenge && target) {
    await recordCollaboration(room, from.id, "challenge", text, target.id, "open", `${run.id}:${task.id}:challenge`, run.id);
    if (canScheduleRoomFollowUp(task.depth)) enqueueTask(run, target.id, "correction", task.depth + 1);
  } else {
    await recordCollaboration(room, from.id, "intermediate", text, undefined, "resolved", `${run.id}:${task.id}:intermediate`, run.id);
  }

  if (task.kind === "question") await resolveRequests(room.id, run.id, from.id, ["question"], text);
  if (task.kind === "correction") await resolveRequests(room.id, run.id, from.id, ["challenge"], text);
  if (task.kind !== "correction" && task.kind !== "question" && canScheduleRoomFollowUp(task.depth)) {
    await enqueueFollowUps(run, room, from, text, members, task.depth);
  }
}

async function resumeRoomRun(runId: string): Promise<void> {
  if (activeRoomRuns.has(runId)) return;
  activeRoomRuns.add(runId);
  try {
    const run = await getRoomRun(runId);
    if (!run || ["completed", "failed", "cancelled"].includes(run.status)) return;
    const room = await getRoom(run.roomId);
    if (!room) {
      run.status = "failed";
      run.error = "Room was deleted before the collaboration run resumed.";
      await persistRoomRun(run);
      return;
    }
    const conversationId = roomConversationId(room.id);
    const userMessage = (await listMessages(conversationId, 500)).find((message) => message.id === run.userMessageId);
    if (!userMessage) {
      run.status = "failed";
      run.error = "The room message for this run could not be found.";
      await persistRoomRun(run);
      return;
    }
    const allBots = await listBots();
    const bots = new Map(allBots.map((bot) => [bot.id, bot]));
    const members = room.memberIds.slice(0, MAX_ROOM_MEMBERS).map((id) => bots.get(id)).filter((bot): bot is Bot => Boolean(bot));
    if (!members.length) {
      run.status = "failed";
      run.error = "This room has no available agents.";
      await persistRoomRun(run);
      return;
    }

    const epoch = stopEpochOf(conversationId);
    run.status = "running";
    run.error = undefined;
    if (!run.tasks.length) {
      const history = await listMessages(conversationId, 500);
      const { bots: responders, route } = await decideResponders(room, members, messageText(userMessage), history, bots);
      for (const responder of responders.slice(0, MAX_ROOM_MEMBERS)) enqueueTask(run, responder.id, "response", 0, route);
    }
    await persistRoomRun(run);

    const initial = run.tasks.filter((task) => task.kind === "response" && task.status === "pending");
    if (initial.length) {
      for (const task of initial) task.status = "running";
      await persistRoomRun(run);
      const results = await Promise.all(initial.map((task) => taskResult(run, task, room, members, bots, conversationId)));
      for (let index = 0; index < initial.length; index++) {
        const task = initial[index];
        const result = results[index];
        task.status = result.reply?.status === "done" ? "completed" : "failed";
        task.error = task.status === "failed" ? result.reply?.error ?? "Agent response did not complete." : undefined;
        await recordTaskResult(run, task, result, room, members, bots);
      }
      await persistRoomRun(run);
    }

    const initialBotIds = new Set(run.tasks.filter((task) => task.kind === "response").map((task) => task.botId));
    const reviewer = members.find((bot) => !initialBotIds.has(bot.id))
      ?? members.find((bot) => bot.id === room.leadId)
      ?? members[0];
    if (members.length > 1 && run.tasks.some((task) => task.kind === "response" && task.status === "completed")) {
      enqueueTask(run, reviewer.id, "review", 1);
      await persistRoomRun(run);
    }

    while (stopEpochOf(conversationId) === epoch) {
      const priority: RoomRunTask["kind"][] = ["review", "question", "verification", "handoff", "correction"];
      const task = priority.flatMap((kind) => run.tasks.filter((candidate) => candidate.kind === kind && candidate.status === "pending"))[0];
      if (!task) break;
      task.status = "running";
      await persistRoomRun(run);
      const result = await taskResult(run, task, room, members, bots, conversationId);
      task.status = result.reply?.status === "done" ? "completed" : "failed";
      task.error = task.status === "failed" ? result.reply?.error ?? "Agent response did not complete." : undefined;
      await recordTaskResult(run, task, result, room, members, bots);
      await persistRoomRun(run);
    }

    if (stopEpochOf(conversationId) !== epoch) {
      run.status = "cancelled";
    } else {
      run.status = run.tasks.some((task) => task.status === "failed") ? "failed" : "completed";
    }
    await persistRoomRun(run);
  } catch (error) {
    const run = await getRoomRun(runId);
    if (run) {
      run.status = "failed";
      run.error = error instanceof Error ? error.message : "Room collaboration failed.";
      await persistRoomRun(run);
    }
    throw error;
  } finally {
    activeRoomRuns.delete(runId);
  }
}

/** Run first responses concurrently, then resume a persisted bounded queue. */
export async function runRoom(room: Room, userMessage: ChatMessage): Promise<void> {
  const run = await createRoomRun(room.id, userMessage.id);
  await resumeRoomRun(run.id);
}
