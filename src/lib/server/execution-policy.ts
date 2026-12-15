import type { RoomRun, RoomRunTask, RouteNote } from "@/lib/shared/types";

export const MAX_ROOM_MEMBERS = 8;
export const MAX_ROOM_TURNS = 16;
export const MAX_ROOM_HANDOFF_DEPTH = 2;

export function canScheduleRoomFollowUp(depth: number): boolean {
  return depth < MAX_ROOM_HANDOFF_DEPTH;
}

export function executionTaskConversationId(runId: string, taskId: string): string {
  return `execution:${runId}:task:${taskId}`;
}

export async function runTaskWithTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Promise<void>,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const taskOutcome = task.then(
    (value) => ({ kind: "completed" as const, value }),
    (error: unknown) => ({ kind: "failed" as const, error }),
  );
  const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
  });
  try {
    const outcome = await Promise.race([taskOutcome, timeout]);
    if (outcome.kind === "timeout") {
      await onTimeout();
      return { timedOut: true };
    }
    if (outcome.kind === "failed") throw outcome.error;
    return { timedOut: false, value: outcome.value };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function enqueueRoomTask(run: RoomRun, task: RoomRunTask, route?: RouteNote): boolean {
  if (run.tasks.length >= MAX_ROOM_TURNS || run.tasks.some((existing) => existing.id === task.id)) return false;
  if (route) task.route = route;
  run.tasks.push(task);
  return true;
}

export function classifyRoomRequest(text: string): "question" | "verification" | "handoff" {
  if (/\b(?:verify|fact[- ]?check|fact check|audit|check)\b/i.test(text)) return "verification";
  return text.includes("?") ? "question" : "handoff";
}

export function recoverInterruptedRoomRun(run: RoomRun): RoomRun | null {
  if (run.status !== "running" && run.status !== "queued") return null;
  for (const task of run.tasks) {
    if (task.status === "running") task.status = "pending";
  }
  run.status = "queued";
  run.updatedAt = new Date().toISOString();
  return run;
}

export interface RetryResult<T> {
  success: boolean;
  value?: T;
  error?: string;
}

export function parseExecutionRoutingDecision(text: string): "chat" | "execution" | null {
  try {
    const parsed = JSON.parse(text.trim()) as { decision?: unknown };
    return parsed.decision === "chat" || parsed.decision === "execution" ? parsed.decision : null;
  } catch {
    return null;
  }
}

export function upsertExecutionApproval<T extends { id: string }>(
  approvals: T[] | undefined,
  approval: T,
): T[] {
  const current = approvals ?? [];
  const index = current.findIndex((item) => item.id === approval.id);
  if (index === -1) return [...current, approval];
  return current.map((item, itemIndex) => itemIndex === index ? approval : item);
}

export async function retryWithFallback<T>(
  candidates: string[],
  maxAttempts: number,
  run: (model: string, attempt: number) => Promise<RetryResult<T>>,
  shouldContinue: () => Promise<boolean> = async () => true,
): Promise<{ success: boolean; value?: T; error?: string; attempts: number }> {
  if (!candidates.length) throw new Error("At least one model candidate is required.");
  let error: string | undefined;
  let attempts = 0;
  while (attempts < maxAttempts && await shouldContinue()) {
    const attempt = attempts;
    attempts += 1;
    try {
      const result = await run(candidates[attempt % candidates.length], attempt + 1);
      if (result.success) return { ...result, attempts: attempt + 1 };
      error = result.error ?? "Attempt failed without an error message.";
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
  }
  return {
    success: false,
    error: error ?? "No model attempt was made because the execution was cancelled.",
    attempts,
  };
}

export function recoverInterruptedTask<T extends {
  status: string;
  attempts: number;
  maxAttempts: number;
  error?: string;
}>(task: T): T | null {
  if (task.status !== "running") return null;
  return {
    ...task,
    status: "pending",
    error: "Recovered after an interrupted server process.",
    attempts: task.attempts >= task.maxAttempts ? Math.max(0, task.maxAttempts - 1) : task.attempts,
  };
}

export function readyTasks<T extends { status: string; dependencies: string[] }>(
  tasks: T[],
  completedIds: Set<string>,
): T[] {
  return tasks.filter((task) => task.status === "pending" && task.dependencies.every((dependency) => completedIds.has(dependency)));
}

export function mayAutoApprove(
  mode: "ask" | "controlled" | "full",
  controlledTools: string[],
  toolName: string,
  args?: unknown,
  actionsThisTurn = 0,
): boolean {
  if (mode === "full") return true;
  if (mode !== "controlled" || !controlledTools.includes(toolName) || actionsThisTurn >= 5) return false;
  return withinControlledAccessLimits(args);
}

export function toolPermissionCategory(toolName: string): "read" | "edit" | "execute" | "mcp" | "other" {
  if (["skill_list", "ask_user"].includes(toolName)) return "read";
  if (["web_search", "read_page", "crawl_site"].includes(toolName)) return "mcp";
  if (toolName === "execute_typescript" || toolName.startsWith("browser_")) return "execute";
  if (["skill_load", "memory_add", "memory_edit"].includes(toolName)) return "edit";
  if (toolName.startsWith("COMPOSIO_") || toolName.startsWith("mcp_")) return "mcp";
  return "other";
}

export function withinControlledAccessLimits(args: unknown): boolean {
  let serialized: string;
  try {
    serialized = JSON.stringify(args ?? {});
  } catch {
    return false;
  }
  if (serialized.length > 4_000) return false;

  const sensitiveArgument = /(amount|total|price|cost|budget|quantity|recipient|destination|url|uri|host|domain|channel|account|target|path)/;
  const inspect = (value: unknown, depth: number): boolean => {
    if (depth > 6) return false;
    if (typeof value === "string") return value.length <= 1_000;
    if (Array.isArray(value)) return value.length <= 20 && value.every((item) => inspect(item, depth + 1));
    if (value && typeof value === "object") {
      return Object.entries(value).every(([key, item]) => {
        const normalizedKey = key.toLowerCase().replace(/[_-]/g, "");
        return !sensitiveArgument.test(normalizedKey) && !["to", "cc", "bcc"].includes(normalizedKey) && inspect(item, depth + 1);
      });
    }
    return true;
  };
  return inspect(args, 0);
}

export function redactSensitiveValue(value: unknown): string {
  const secretKey = /(?:token|secret|password|passwd|authorization|api[_-]?key|credential|private[_-]?key)/i;
  const redact = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(redact);
    if (item && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item).map(([key, child]) => [key, secretKey.test(key) ? "[REDACTED]" : redact(child)]),
      );
    }
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object") return redact(parsed);
        } catch {
          // Keep the text fallback for non-JSON tool arguments.
        }
      }
      return item
        .replace(/(["']?)(api[_-]?key|token|password|secret|authorization)(["']?)(\s*[:=]\s*)(["']?)(?:Bearer\s+)?[^\s,"'}]+/gi, "$1$2$3$4$5[REDACTED]")
        .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]");
    }
    return item;
  };
  try {
    const safe = redact(value);
    return (typeof safe === "string" ? safe : JSON.stringify(safe) ?? "").slice(0, 4_000);
  } catch {
    return "[REDACTED: preview unavailable]";
  }
}

export async function applyApprovalDecision<T>(
  resolution: "allow_once" | "allow_always" | "reject" | "expired" | "cancelled",
  execute: () => Promise<T>,
  decline: () => Promise<void>,
): Promise<T | undefined> {
  if (resolution === "reject" || resolution === "expired" || resolution === "cancelled") {
    await decline();
    return undefined;
  }
  return execute();
}

export interface StructuredReviewFindings {
  verdict: "challenge" | "verified" | "inconclusive";
  targetBotId?: string;
  targetBotHandle?: string;
  claimsAudited: string[];
  evidenceAssessment: string;
  materialDefects: string[];
  recommendations?: string;
  confidence: number;
}

export function parseReviewFindings(
  text: string,
  members: Array<{ id: string; name: string; handle: string }>,
): StructuredReviewFindings {
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i) || text.match(/(\{[\s\S]*"verdict"[\s\S]*\})/i);
  let parsed: Partial<StructuredReviewFindings> | null = null;
  if (jsonMatch) {
    try {
      parsed = JSON.parse(jsonMatch[1]) as Partial<StructuredReviewFindings>;
    } catch {
      // try fallback
    }
  }

  const findBot = (ref?: string) => {
    if (!ref || ref === "none") return undefined;
    const clean = ref.replace(/^@/, "").toLowerCase().trim();
    return members.find((m) => m.id === ref || m.handle.toLowerCase() === clean || m.name.toLowerCase() === clean);
  };

  if (
    parsed &&
    (parsed.verdict === "challenge" || parsed.verdict === "verified" || parsed.verdict === "inconclusive") &&
    typeof parsed.evidenceAssessment === "string" &&
    parsed.evidenceAssessment.trim() &&
    Array.isArray(parsed.claimsAudited) &&
    Array.isArray(parsed.materialDefects) &&
    typeof parsed.confidence === "number" &&
    Number.isFinite(parsed.confidence) &&
    parsed.confidence >= 0 &&
    parsed.confidence <= 1 &&
    (parsed.verdict !== "verified" || (parsed.claimsAudited.length > 0 && parsed.materialDefects.length === 0))
  ) {
    const targetBot = findBot(parsed.targetBotHandle) || findBot(parsed.targetBotId);
    return {
      verdict: parsed.verdict,
      targetBotId: targetBot?.id,
      targetBotHandle: targetBot?.handle || parsed.targetBotHandle,
      claimsAudited: Array.isArray(parsed.claimsAudited) ? parsed.claimsAudited.map(String) : [],
      evidenceAssessment: String(parsed.evidenceAssessment || "").trim(),
      materialDefects: Array.isArray(parsed.materialDefects) ? parsed.materialDefects.map(String) : [],
      recommendations: parsed.recommendations ? String(parsed.recommendations).trim() : undefined,
      confidence: parsed.confidence,
    };
  }

  return {
    verdict: "inconclusive",
    claimsAudited: [],
    evidenceAssessment: "Review output was missing valid structured findings.",
    materialDefects: [],
    confidence: 0,
  };
}

export function isChallengeContent(text: string): boolean {
  return Boolean(text.match(/\[CHALLENGE\]|\b(?:challenge|contradiction|dispute|discrepancy|material defect|refute|unsupported claim)\b/i));
}

const STOPWORDS = new Set([
  "a", "about", "above", "after", "again", "against", "all", "am", "an", "and", "any", "are", "aren't",
  "as", "at", "be", "because", "been", "before", "being", "below", "between", "both", "but", "by",
  "can", "can't", "cannot", "could", "couldn't", "did", "didn't", "do", "does", "doesn't", "doing",
  "don't", "down", "during", "each", "few", "for", "from", "further", "had", "hadn't", "has", "hasn't",
  "have", "haven't", "having", "he", "he'd", "he'll", "he's", "her", "here", "here's", "hers", "herself",
  "him", "himself", "his", "how", "how's", "i", "i'd", "i'll", "i'm", "i've", "if", "in", "into",
  "is", "isn't", "it", "it's", "its", "itself", "let's", "me", "more", "most", "mustn't", "my",
  "myself", "no", "nor", "not", "of", "off", "on", "once", "only", "or", "other", "ought", "our",
  "ours", "ourselves", "out", "over", "own", "same", "shan't", "she", "she'd", "she'll", "she's",
  "should", "shouldn't", "so", "some", "such", "than", "that", "that's", "the", "their", "theirs",
  "them", "themselves", "then", "there", "there's", "these", "they", "they'd", "they'll", "they're",
  "they've", "this", "those", "through", "to", "too", "under", "until", "up", "very", "was", "wasn't",
  "we", "we'd", "we'll", "we're", "we've", "were", "weren't", "what", "what's", "when", "when's",
  "where", "where's", "which", "while", "who", "who's", "whom", "why", "why's", "with", "won't",
  "would", "wouldn't", "you", "you'd", "you'll", "you're", "you've", "your", "yours", "yourself",
  "yourselves", "please", "like", "want", "need", "today", "show", "help", "also", "just"
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w));
}

function stem(word: string): string {
  return word
    .toLowerCase()
    .replace(/(ing|tion|tions|ment|ments|ies|ied|es|s|ed|ly|al|ic|ive|able|ible|e)$/, "")
    .replace(/(.)\1$/, "$1")
    .trim();
}

export function identifyRelevantSkills<T extends {
  name: string;
  category: string;
  description: string;
  instructions?: string;
  outputFormat?: string;
}>(
  text: string,
  skills: T[],
): T[] {
  if (!text || !skills.length) return [];
  const normalized = text.toLowerCase();
  const inputTokens = tokenize(text);
  if (!inputTokens.length) return [];

  const inputStems = new Set(inputTokens.map(stem));
  const scored: Array<{ skill: T; score: number }> = [];

  for (const skill of skills) {
    let score = 0;
    const skillNameLower = skill.name.toLowerCase();

    // Direct invocation by skill name has highest confidence
    if (normalized.includes(skillNameLower)) {
      score += 15;
    }

    // Dynamic semantic scoring across skill definition without fixed keyword maps
    const skillCorpus = [
      skill.name,
      skill.category,
      skill.description,
      skill.instructions ?? "",
      skill.outputFormat ?? "",
    ].join(" ");

    const skillTokens = tokenize(skillCorpus);
    const skillStems = new Map<string, number>();
    for (const token of skillTokens) {
      const s = stem(token);
      if (s.length > 2) skillStems.set(s, (skillStems.get(s) ?? 0) + 1);
    }

    let distinctConceptMatches = 0;
    for (const userStem of inputStems) {
      if (skillStems.has(userStem)) {
        distinctConceptMatches++;
        score += skillNameLower.includes(userStem) ? 4 : 2.5;
      }
    }

    // Intent gate: casual isolated words (e.g. "model" or "market") do NOT activate a skill
    if (score < 10 && distinctConceptMatches < 2) {
      continue;
    }

    if (normalized.includes(skill.category.toLowerCase())) {
      score += 3;
    }

    const actionSynonyms: Record<string, string[]> = {
      review: ["audit", "inspect", "check", "examine"],
      audit: ["review", "inspect", "check"],
      analyze: ["evaluate", "assess", "benchmark", "diagnose"],
      create: ["build", "generate", "draft", "write"],
    };

    const actionVerbs = ["analyze", "analyse", "audit", "benchmark", "build", "calculate", "compare", "create", "draft", "evaluate", "forecast", "generate", "inspect", "model", "prospect", "research", "review", "simulate"];
    for (const v of actionVerbs) {
      if (normalized.includes(v)) {
        if (skillCorpus.toLowerCase().includes(v)) {
          score += 2;
        } else {
          const synonyms = actionSynonyms[v] ?? [];
          if (synonyms.some((syn) => skillCorpus.toLowerCase().includes(syn))) {
            score += 1.5;
          }
        }
      }
    }

    if (score >= 5) {
      scored.push({ skill, score });
    }
  }

  return scored.sort((a, b) => b.score - a.score).map((s) => s.skill);
}
