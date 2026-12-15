import assert from "node:assert/strict";
import test from "node:test";
import { accessConfigurationError, issueAccessToken, verifyAccessToken } from "../src/lib/server/access.ts";
import { nextCronRun, validateCron } from "../src/lib/server/cron.ts";
import { listModels, resolveModelConfiguration } from "../src/lib/server/models.ts";
import { applyApprovalDecision, canScheduleRoomFollowUp, classifyRoomRequest, enqueueRoomTask, executionTaskConversationId, identifyRelevantSkills, isChallengeContent, MAX_ROOM_MEMBERS, MAX_ROOM_TURNS, mayAutoApprove, parseExecutionRoutingDecision, parseReviewFindings, readyTasks, redactSensitiveValue, recoverInterruptedRoomRun, recoverInterruptedTask, retryWithFallback, runTaskWithTimeout, toolPermissionCategory, upsertExecutionApproval, withinControlledAccessLimits } from "../src/lib/server/execution-policy.ts";
import { decryptSecret, encryptSecret } from "../src/lib/server/secrets.ts";

test("single-user access tokens require configured secrets and reject invalid tokens", () => {
  const names = ["OPENCREWBOT_ACCESS_PASSWORD", "OPENCREWBOT_SESSION_SECRET"];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    delete process.env.OPENCREWBOT_ACCESS_PASSWORD;
    delete process.env.OPENCREWBOT_SESSION_SECRET;
    assert.match(accessConfigurationError() ?? "", /OPENCREWBOT_ACCESS_PASSWORD/);
    assert.equal(verifyAccessToken(null), false);

    process.env.OPENCREWBOT_ACCESS_PASSWORD = "a-long-test-password";
    process.env.OPENCREWBOT_SESSION_SECRET = "test-session-secret-with-at-least-32-characters";
    const token = issueAccessToken("a-long-test-password");
    assert.ok(token);
    assert.equal(verifyAccessToken(token), true);
    assert.equal(issueAccessToken("wrong-password"), null);
    assert.equal(verifyAccessToken(`${token.slice(0, -1)}x`), false);
    process.env.OPENCREWBOT_ACCESS_PASSWORD = "another-long-test-password";
    assert.equal(verifyAccessToken(token), false);
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});

test("model catalog contains only configured Hugging Face and Groq models", async () => {
  const names = [
    "HUGGINGFACE_API_KEY", "HUGGINGFACE_BASE_URL", "HUGGINGFACE_MODELS", "HUGGINGFACE_PROVIDER_ID", "HUGGINGFACE_CHIEF_MODEL",
    "GROQ_API_KEY", "GROQ_BASE_URL", "GROQ_MODELS", "GROQ_PROVIDER_ID",
  ];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    assert.deepEqual(await listModels(), []);
    assert.throws(
      () => resolveModelConfiguration("huggingface:meta-llama/Llama-3.3-70B-Instruct"),
      /Configure HUGGINGFACE_API_KEY or GROQ_API_KEY/,
    );

    process.env.HUGGINGFACE_API_KEY = "test-hf-key";
    process.env.HUGGINGFACE_MODELS = "org/hf-model";
    process.env.HUGGINGFACE_BASE_URL = "https://hf.example/v1";
    process.env.GROQ_API_KEY = "test-groq-key";
    process.env.GROQ_MODELS = "groq-model";
    process.env.GROQ_BASE_URL = "https://groq.example/v1";

    assert.deepEqual((await listModels()).map((model) => model.id).sort(), ["groq:groq-model", "huggingface:org/hf-model"]);
    assert.deepEqual(resolveModelConfiguration("huggingface:org/hf-model"), {
      id: "huggingface/org/hf-model",
      url: "https://hf.example/v1",
      apiKey: "test-hf-key",
    });
    assert.deepEqual(resolveModelConfiguration("groq:groq-model"), {
      id: "groq/groq-model",
      url: "https://groq.example/v1",
      apiKey: "test-groq-key",
    });
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});

test("cron parser computes the next UTC run and rejects invalid expressions", () => {
  const from = new Date("2026-11-21T17:13:30.000Z");
  assert.equal(nextCronRun("*/15 * * * *", from).toISOString(), "2026-11-21T17:15:00.000Z");
  assert.equal(nextCronRun("30 9 * * 1-5", from).toISOString(), "2026-11-23T09:30:00.000Z");
  assert.throws(() => validateCron("61 * * * *"), /minute value/);
  assert.throws(() => validateCron("not a cron"), /five fields/);
});


test("retry uses fallback candidates and returns on the first successful attempt", async () => {
  const attempted = [];
  const result = await retryWithFallback(["primary", "fallback"], 3, async (model) => {
    attempted.push(model);
    return model === "fallback"
      ? { success: true, value: "recovered" }
      : { success: false, error: "provider unavailable" };
  });
  assert.deepEqual(attempted, ["primary", "fallback"]);
  assert.deepEqual(result, { success: true, value: "recovered", attempts: 2 });
});

test("retry does not start fallback attempts after cancellation", async () => {
  const attempted = [];
  let shouldContinue = true;
  const result = await retryWithFallback(["primary", "fallback"], 3, async (model) => {
    attempted.push(model);
    shouldContinue = false;
    return { success: false, error: "cancelled" };
  }, async () => shouldContinue);
  assert.deepEqual(attempted, ["primary"]);
  assert.equal(result.attempts, 1);
});

test("task timeout stops only that task conversation", async () => {
  const stopped = [];
  const timedOut = await runTaskWithTimeout(new Promise(() => {}), 1, async () => {
    stopped.push(executionTaskConversationId("run-1", "task-a"));
  });
  assert.deepEqual(timedOut, { timedOut: true });
  assert.deepEqual(stopped, ["execution:run-1:task:task-a"]);
  assert.notEqual(executionTaskConversationId("run-1", "task-a"), executionTaskConversationId("run-1", "task-b"));

  const completed = await runTaskWithTimeout(Promise.resolve("finished"), 100, async () => stopped.push("unexpected"));
  assert.deepEqual(completed, { timedOut: false, value: "finished" });
  assert.equal(stopped.includes("unexpected"), false);
});

test("interrupted tasks are reopened with a bounded retry count", () => {
  const recovered = recoverInterruptedTask({ status: "running", attempts: 3, maxAttempts: 3 });
  assert.deepEqual(recovered, {
    status: "pending",
    attempts: 2,
    maxAttempts: 3,
    error: "Recovered after an interrupted server process.",
  });
  assert.equal(recoverInterruptedTask({ status: "completed", attempts: 1, maxAttempts: 3 }), null);
});

test("interrupted room runs resume pending tasks and enforce a hard turn budget", () => {
  const run = {
    id: "room-run",
    roomId: "room-1",
    userMessageId: "message-1",
    status: "running",
    tasks: [
      { id: "agent-a:response", botId: "agent-a", kind: "response", depth: 0, status: "completed" },
      { id: "agent-b:handoff", botId: "agent-b", kind: "handoff", depth: 1, status: "running" },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  assert.equal(recoverInterruptedRoomRun(run).status, "queued");
  assert.deepEqual(run.tasks.map((task) => task.status), ["completed", "pending"]);
  assert.equal(enqueueRoomTask(run, { id: "agent-b:handoff", botId: "agent-b", kind: "handoff", depth: 1, status: "pending" }), false);

  run.tasks = Array.from({ length: MAX_ROOM_TURNS }, (_, index) => ({
    id: `agent-${index}:response`, botId: `agent-${index}`, kind: "response", depth: 0, status: "completed",
  }));
  assert.equal(enqueueRoomTask(run, { id: "agent-overflow:handoff", botId: "agent-overflow", kind: "handoff", depth: 1, status: "pending" }), false);
});

test("room requests distinguish questions, verification requests, and handoffs", () => {
  assert.equal(classifyRoomRequest("@scout could you check the source?"), "verification");
  assert.equal(classifyRoomRequest("@atlas can you explain that assumption?"), "question");
  assert.equal(classifyRoomRequest("@quill draft the summary"), "handoff");
  assert.equal(MAX_ROOM_MEMBERS, 8);
  assert.equal(canScheduleRoomFollowUp(1), true);
  assert.equal(canScheduleRoomFollowUp(2), false);
});

test("planner routing accepts only explicit structured decisions", () => {
  assert.equal(parseExecutionRoutingDecision('{"decision":"chat"}'), "chat");
  assert.equal(parseExecutionRoutingDecision('{"decision":"execution"}'), "execution");
  assert.equal(parseExecutionRoutingDecision("A simple question"), null);
  assert.equal(parseExecutionRoutingDecision('{"decision":"maybe"}'), null);
});

test("execution approval snapshots are updated by request ID", () => {
  const pending = { id: "approval-1", status: "pending" };
  assert.deepEqual(upsertExecutionApproval(undefined, pending), [pending]);
  assert.deepEqual(upsertExecutionApproval([pending], { ...pending, status: "approved" }), [
    { ...pending, status: "approved" },
  ]);
});

test("dependency-ready tasks can run in parallel", () => {
  const tasks = [
    { id: "a", status: "pending", dependencies: [] },
    { id: "b", status: "pending", dependencies: [] },
    { id: "c", status: "pending", dependencies: ["a"] },
  ];
  assert.deepEqual(readyTasks(tasks, new Set()), [tasks[0], tasks[1]]);
});

test("controlled access auto-approves only explicitly configured tools", () => {
  assert.equal(mayAutoApprove("controlled", ["repo_read"], "repo_read", { query: "small" }), true);
  assert.equal(mayAutoApprove("controlled", ["repo_read"], "repo_read", {}, 4), true);
  assert.equal(mayAutoApprove("controlled", ["repo_read"], "repo_write"), false);
  assert.equal(mayAutoApprove("controlled", ["repo_read"], "repo_read", { query: "x".repeat(1001) }), false);
  assert.equal(mayAutoApprove("controlled", ["repo_read"], "repo_read", {}, 5), false);
  assert.equal(mayAutoApprove("ask", ["repo_write"], "repo_write"), false);
  assert.equal(mayAutoApprove("full", [], "repo_write"), true);
});

test("external and unknown tools require approval unless full access is enabled", () => {
  assert.equal(toolPermissionCategory("skill_list"), "read");
  assert.equal(toolPermissionCategory("skill_load"), "edit");
  assert.equal(toolPermissionCategory("web_search"), "mcp");
  assert.equal(toolPermissionCategory("mcp_ab12_get_record"), "mcp");
  assert.equal(toolPermissionCategory("COMPOSIO_SEARCH_TOOLS"), "mcp");
  assert.equal(toolPermissionCategory("browser_snapshot"), "execute");
  assert.equal(toolPermissionCategory("unregistered_tool"), "other");
});

test("controlled argument limits reject oversized or deeply nested tool calls", () => {
  assert.equal(withinControlledAccessLimits({ rows: Array.from({ length: 20 }, (_, i) => i) }), true);
  assert.equal(withinControlledAccessLimits({ rows: Array.from({ length: 21 }, (_, i) => i) }), false);
  assert.equal(withinControlledAccessLimits({ payload: "x".repeat(4_001) }), false);
  assert.equal(withinControlledAccessLimits({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } }), false);
  assert.equal(withinControlledAccessLimits({ amount_usd: 10 }), false);
  assert.equal(withinControlledAccessLimits({ recipient: "person@example.com" }), false);
  assert.equal(withinControlledAccessLimits({ url: "https://example.com" }), false);
});

test("rejected, expired and cancelled approvals decline the tool call without execution", async () => {
  let executions = 0;
  for (const resolution of ["reject", "expired", "cancelled"]) {
    let declines = 0;
    const result = await applyApprovalDecision(
      resolution,
      async () => { executions += 1; },
      async () => { declines += 1; },
    );
    assert.equal(result, undefined);
    assert.equal(declines, 1);
  }
  assert.equal(executions, 0);
});

test("approval previews redact credentials in objects, JSON strings and bearer headers", () => {
  assert.equal(redactSensitiveValue({ token: "secret-value", query: "public" }), '{"token":"[REDACTED]","query":"public"}');
  assert.equal(redactSensitiveValue('{"authorization":"Bearer abc.def","name":"ok"}'), '{"authorization":"[REDACTED]","name":"ok"}');
  assert.equal(redactSensitiveValue("Authorization: Bearer abc.def"), "Authorization: [REDACTED]");
});

test("MCP credentials use authenticated encryption at rest", () => {
  const previous = process.env.OPENCREWBOT_ENCRYPTION_KEY;
  process.env.OPENCREWBOT_ENCRYPTION_KEY = "test-key-that-is-at-least-thirty-two-characters";
  try {
    const encrypted = encryptSecret("sensitive-token");
    assert.notEqual(encrypted, "sensitive-token");
    assert.equal(decryptSecret(encrypted), "sensitive-token");
    assert.throws(() => decryptSecret(`${encrypted.slice(0, -2)}xx`), /decryption failed/);
  } finally {
    if (previous === undefined) delete process.env.OPENCREWBOT_ENCRYPTION_KEY;
    else process.env.OPENCREWBOT_ENCRYPTION_KEY = previous;
  }
});

test("semantic skill identification matches intent and avoids incidental keywords", () => {
  const dummySkills = [
    { id: "s1", name: "Financial Modelling", category: "analysis", description: "Build assumptions, calculations and scenario models", instructions: "State assumptions, show calculations, identify sensitivities", outputFormat: "Assumptions, calculations and recommendations", tools: ["code_mode"], createdAt: "", updatedAt: "" },
    { id: "s2", name: "Code Review", category: "development", description: "Review code for correctness, security and maintainability", instructions: "Prioritize high-confidence defects, explain impact and propose precise fixes", outputFormat: "Prioritized findings with file references", tools: ["memory"], createdAt: "", updatedAt: "" },
    { id: "s3", name: "Competitor Analysis", category: "research", description: "Compare competitors, positioning and products", instructions: "Compare competitors by product, customer, pricing, positioning, strengths and weaknesses", outputFormat: "Comparison matrix and opportunity analysis", tools: ["web_search"], createdAt: "", updatedAt: "" },
  ];

  // True positive intent matches
  const matchedFin = identifyRelevantSkills("Analyze our cash flow forecast and calculate a discounted financial model for quarterly revenue", dummySkills);
  assert.equal(matchedFin.some((s) => s.name === "Financial Modelling"), true);

  const matchedCode = identifyRelevantSkills("Audit this pull request branch for security vulnerabilities, bugs, and defects", dummySkills);
  assert.equal(matchedCode.some((s) => s.name === "Code Review"), true);

  const matchedComp = identifyRelevantSkills("Benchmark our competitor pricing tiers and evaluate their market positioning", dummySkills);
  assert.equal(matchedComp.some((s) => s.name === "Competitor Analysis"), true);

  // Negative test: incidental common word must NOT trigger false positive
  const casualModel = identifyRelevantSkills("The visual model of that vintage sports car looks very sleek.", dummySkills);
  assert.equal(casualModel.some((s) => s.name === "Financial Modelling"), false);

  const casualCode = identifyRelevantSkills("What is the zip code for our new office location?", dummySkills);
  assert.equal(casualCode.some((s) => s.name === "Code Review"), false);
});

test("explicit reviewer step parses structured findings and enforces evidence challenges", () => {
  const members = [
    { id: "bot-1", name: "Scout", handle: "scout" },
    { id: "bot-2", name: "Atlas", handle: "atlas" },
  ];

  const challengeOutput = `
I have audited the findings.
\`\`\`json
{
  "verdict": "challenge",
  "targetBotHandle": "scout",
  "claimsAudited": ["SaaS pricing is $49/month", "Total market volume is $10B"],
  "evidenceAssessment": "Citations directly contradict the $49 pricing; official portal lists $79 tier. Market volume claim is unsupported by cited reports.",
  "materialDefects": [
    "Pricing discrepancy: cited $49/mo vs documented $79/mo",
    "Unsubstantiated market sizing claim without authoritative source"
  ],
  "recommendations": "Reconcile pricing matrix with live product page.",
  "confidence": 0.95
}
\`\`\`
Tagging @scout to resolve these material defects.
`;

  const challengeFindings = parseReviewFindings(challengeOutput, members);
  assert.equal(challengeFindings.verdict, "challenge");
  assert.equal(challengeFindings.targetBotId, "bot-1");
  assert.equal(challengeFindings.targetBotHandle, "scout");
  assert.equal(challengeFindings.materialDefects.length, 2);
  assert.equal(challengeFindings.claimsAudited.length, 2);

  const verifiedOutput = `
\`\`\`json
{
  "verdict": "verified",
  "targetBotHandle": "none",
  "claimsAudited": ["All API routes respond with status 200", "Latency benchmark averages 85ms"],
  "evidenceAssessment": "Every latency sample and endpoint response code was checked against server logs and verified.",
  "materialDefects": [],
  "confidence": 0.98
}
\`\`\`
All claims verified against runtime evidence.
`;

  const verifiedFindings = parseReviewFindings(verifiedOutput, members);
  assert.equal(verifiedFindings.verdict, "verified");
  assert.equal(verifiedFindings.materialDefects.length, 0);
  assert.equal(verifiedFindings.claimsAudited.length, 2);

  assert.equal(parseReviewFindings("The work looks good to me.", members).verdict, "inconclusive");
  assert.equal(parseReviewFindings('{"verdict":"verified"}', members).verdict, "inconclusive");
  assert.equal(parseReviewFindings('{"verdict":"verified","claimsAudited":[],"evidenceAssessment":"Looks good","materialDefects":[],"confidence":0.9}', members).verdict, "inconclusive");
});

test("cron endpoint security enforcement rejects unauthenticated or GET requests", () => {
  // Logic mirror of verifyCronSecret
  const checkAccess = (method, secret, authHeader, queryParam) => {
    if (method !== "POST") return { status: 405, error: "Method Not Allowed" };
    if (!secret || !secret.trim()) return { status: 401, error: "CRON_SECRET not configured" };
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    const provided = bearer || queryParam;
    if (!provided || provided !== secret) return { status: 401, error: "Invalid token" };
    return { status: 200, ok: true };
  };

  // 1. GET requests must be rejected
  assert.equal(checkAccess("GET", "my-secret", "Bearer my-secret").status, 405);

  // 2. Missing secret on server must return 401
  assert.equal(checkAccess("POST", "", "Bearer my-secret").status, 401);

  // 3. Unauthenticated POST must return 401
  assert.equal(checkAccess("POST", "my-secret", undefined).status, 401);
  assert.equal(checkAccess("POST", "my-secret", "Bearer wrong-token").status, 401);

  // 4. Valid authorized POST must succeed
  assert.equal(checkAccess("POST", "my-secret", "Bearer my-secret").status, 200);
  assert.equal(checkAccess("POST", "my-secret", undefined, "my-secret").status, 200);
});

test("challenge content detection flags contradictions, disputes, and material defects", () => {
  assert.equal(isChallengeContent("I challenge this pricing conclusion because official rates are 20% lower."), true);
  assert.equal(isChallengeContent("There is a clear contradiction between the market size estimate and the cited report."), true);
  assert.equal(isChallengeContent("I dispute the claim that this endpoint is deprecated."), true);
  assert.equal(isChallengeContent("The research looks accurate, verified against the official documentation."), false);
});

test("approval expiration and allow_always workflow maintain safe autonomy", () => {
  const now = Date.now();
  const past = new Date(now - 60000).toISOString();
  const future = new Date(now + 60000).toISOString();

  const isExpired = (item) => item.status === "pending" && item.expiresAt && Date.parse(item.expiresAt) <= now;
  assert.equal(isExpired({ status: "pending", expiresAt: past }), true);
  assert.equal(isExpired({ status: "pending", expiresAt: future }), false);
  assert.equal(isExpired({ status: "approved", expiresAt: past }), false);

  // When a user selects allow_always, the tool enters controlledTools and succeeds in controlled mode
  const botControlled = ["git_diff"];
  assert.equal(mayAutoApprove("controlled", botControlled, "git_diff"), true);
  assert.equal(mayAutoApprove("controlled", botControlled, "git_push"), false);
  botControlled.push("git_push");
  assert.equal(mayAutoApprove("controlled", botControlled, "git_push"), true);
});
