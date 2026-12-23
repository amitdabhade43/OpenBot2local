export {};

/**
 * Real local-model integration check.
 *
 * Run with: bun --env-file=.env.local local-backend/smoke-test.ts
 * Requires the local model server and OpenBot local backend to be running.
 */
const backendUrl = (process.env.LOCAL_BACKEND_URL ?? `http://127.0.0.1:${process.env.LOCAL_BACKEND_PORT ?? "3210"}`).replace(/\/+$/, "");
const modelBaseUrl = (process.env.LOCAL_LLM_BASE_URL ?? "http://127.0.0.1:52072/v1").replace(/\/+$/, "");
const apiKey = process.env.LOCAL_LLM_API_KEY ?? "local-only";
const timeoutMs = Number(process.env.LOCAL_LLM_TIMEOUT_MS ?? 180_000);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function getJson(url: string, timeout = 10_000): Promise<any> {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`GET ${url} returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  return response.json();
}

console.log("OpenBot local end-to-end smoke test");
console.log(`Backend: ${backendUrl}`);
console.log(`Model endpoint: ${modelBaseUrl}`);

const modelList = await getJson(`${modelBaseUrl}/models`);
const modelIds = Array.isArray(modelList?.data)
  ? modelList.data.map((entry: { id?: unknown }) => entry.id).filter((id: unknown): id is string => typeof id === "string")
  : [];
assert(modelIds.length > 0, "The local model endpoint returned no model IDs at /models.");
const health = await getJson(`${backendUrl}/health`);
assert(health.status === "ok", "The OpenBot backend health endpoint did not return status=ok.");
assert(typeof health.model === "string" && health.model.length > 0, "The backend did not report its configured model ID.");
assert(modelIds.includes(health.model), `Configured backend model "${health.model}" is not listed by ${modelBaseUrl}/models. Available: ${modelIds.join(", ")}. Set LOCAL_LLM_MODEL to the exact model ID.`);
console.log(`PASS model discovery: ${health.model}`);

const runtimeInfo = await getJson(`${backendUrl}/api/copilotkit/info`);
assert(runtimeInfo?.agents && typeof runtimeInfo.agents === "object", "CopilotKit /info did not return an agents object.");
assert("default" in runtimeInfo.agents, "CopilotKit runtime is missing its default agent.");
console.log("PASS CopilotKit v2 runtime discovery");

const created = await fetch(`${backendUrl}/api/local/v1/threads`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ title: "Local model smoke test" }),
  signal: AbortSignal.timeout(10_000),
});
assert(created.status === 201, `Thread creation returned HTTP ${created.status}: ${(await created.text()).slice(0, 500)}`);
const thread = await created.json() as { id?: string };
assert(typeof thread.id === "string" && thread.id.length > 0, "Thread creation did not return an ID.");

const runId = `smoke-${crypto.randomUUID()}`;
const started = Date.now();
const runResponse = await fetch(`${backendUrl}/api/local/v1/threads/${encodeURIComponent(thread.id)}/runs`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ runId, messages: [{ role: "user", content: "Reply with a short greeting and state that you are running locally." }] }),
  signal: AbortSignal.timeout(timeoutMs + 10_000),
});
assert(runResponse.status === 200, `Run start returned HTTP ${runResponse.status}: ${(await runResponse.text()).slice(0, 1000)}`);
assert(runResponse.headers.get("content-type")?.includes("text/event-stream"), "Run response is not an SSE stream.");
const rawEvents = await runResponse.text();
const events = rawEvents.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => {
  try { return JSON.parse(line.slice(5).trim()) as Record<string, unknown>; } catch { return null; }
}).filter((event): event is Record<string, unknown> => event !== null);
assert(events.some((event) => event.type === "RUN_STARTED"), "No RUN_STARTED event was received.");
assert(events.some((event) => event.type === "TEXT_MESSAGE_CONTENT" && typeof event.delta === "string" && event.delta.length > 0), "The model returned no streamed text deltas.");
assert(events.some((event) => event.type === "RUN_FINISHED"), `The run did not finish successfully. Last event: ${JSON.stringify(events.at(-1))}`);
console.log(`PASS real model streaming: ${Date.now() - started} ms`);

const [statusResponse, messagesResponse, historyResponse] = await Promise.all([
  fetch(`${backendUrl}/api/local/v1/runs/${encodeURIComponent(runId)}`),
  fetch(`${backendUrl}/api/local/v1/threads/${encodeURIComponent(thread.id)}/messages`),
  fetch(`${backendUrl}/api/local/v1/threads/${encodeURIComponent(thread.id)}/runs`),
]);
assert(statusResponse.ok && messagesResponse.ok && historyResponse.ok, "One or more durable history endpoints returned an error.");
const status = await statusResponse.json() as { run?: { status?: string; lastEventId?: number } };
const messages = await messagesResponse.json() as { messages?: Array<{ role?: string; content?: string }> };
const history = await historyResponse.json() as { runs?: Array<{ id?: string; status?: string }> };
assert(status.run?.status === "completed", `Expected completed run status, received ${status.run?.status ?? "missing"}.`);
assert((status.run.lastEventId ?? 0) >= events.length, "Persisted event cursor is unexpectedly behind the received stream.");
assert(messages.messages?.some((message) => message.role === "assistant" && message.content?.trim()), "Assistant transcript was not persisted.");
assert(history.runs?.some((run) => run.id === runId && run.status === "completed"), "Completed run was not present in thread history.");
const replayResponse = await fetch(`${backendUrl}/api/local/v1/runs/${encodeURIComponent(runId)}/events?after=1`, { signal: AbortSignal.timeout(10_000) });
assert(replayResponse.ok && replayResponse.headers.get("content-type")?.includes("text/event-stream"), "Durable event replay endpoint did not return SSE.");
const replayText = await replayResponse.text();
assert(replayText.includes('"type":"RUN_FINISHED"'), "Durable event replay did not include RUN_FINISHED.");
assert(!replayText.includes('"type":"RUN_STARTED"'), "Event replay after cursor 1 unexpectedly repeated RUN_STARTED.");
console.log("PASS durable run status, event cursor, transcript persistence and SSE replay");
console.log("PASS all local integration checks. This verifies the configured model endpoint, not hosted services.");
