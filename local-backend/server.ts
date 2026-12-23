import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { createLocalCopilotRuntime } from "./copilotkit-runtime";

type LocalConfig = {
  modelBaseUrl: string;
  modelName: string;
  apiKey: string;
  requestTimeoutMs: number;
};

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

const DEFAULT_CONFIG: LocalConfig = {
  modelBaseUrl: process.env.LOCAL_LLM_BASE_URL ?? "http://127.0.0.1:52072/v1",
  modelName: process.env.LOCAL_LLM_MODEL ?? "phi-4",
  apiKey: process.env.LOCAL_LLM_API_KEY ?? "local-only",
  requestTimeoutMs: Number(process.env.LOCAL_LLM_TIMEOUT_MS ?? 120_000),
};

export function openLocalDatabase(path = process.env.LOCAL_DB_PATH ?? "./.local-data/openbot-local.sqlite") {
  if (path !== ":memory:") {
    const directory = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
    if (directory) mkdirSync(directory, { recursive: true });
  }
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New conversation',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      run_id TEXT,
      role TEXT NOT NULL CHECK(role IN ('user','assistant')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_thread_created ON messages(thread_id, created_at);
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'default',
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memories_scope_created ON memories(scope, created_at DESC);
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function event(type: string, fields: Record<string, unknown> = {}) {
  return `data: ${JSON.stringify({ type, ...fields })}

`;
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (part && typeof part === "object" && "text" in part) return String(part.text ?? "");
      return "";
    }).join("");
  }
  return "";
}

function findMemories(db: Database, input: string, limit = 5) {
  const terms = [...new Set(input.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])].slice(0, 8);
  if (!terms.length) return [] as { content: string }[];
  const clauses = terms.map(() => "lower(content) LIKE ?").join(" OR ");
  return db.query(`SELECT content FROM memories WHERE scope = 'default' AND (${clauses}) ORDER BY created_at DESC LIMIT ?`)
    .all(...terms.map((term) => `%${term}%`), limit) as { content: string }[];
}

async function* modelDeltas(
  messages: ChatMessage[],
  config: LocalConfig,
  fetcher: typeof fetch,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const base = config.modelBaseUrl.replace(/\/+$/, "");
  const response = await fetcher(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({ model: config.modelName, messages, stream: true }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(config.requestTimeoutMs)]),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 1000);
    throw new Error(`Local model returned HTTP ${response.status}: ${detail}`);
  }
  if (!response.body) throw new Error("Local model returned an empty response stream.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") return;
        try {
          const parsed = JSON.parse(payload);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (typeof delta === "string" && delta.length) yield delta;
        } catch {
          // Ignore non-JSON SSE comments/keepalives; malformed model payloads are not user text.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function createLocalApi(
  db: Database,
  config: LocalConfig = DEFAULT_CONFIG,
  fetcher: typeof fetch = fetch,
  copilotRuntime?: (request: Request) => Promise<Response>,
) {
  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const corsOrigin = request.headers.get("origin") ?? "";
    const allowedOrigins = new Set(["http://localhost:3010", "http://127.0.0.1:3010"]);
    const requestedHeaders = request.headers.get("access-control-request-headers");
    const cors = corsOrigin && allowedOrigins.has(corsOrigin) ? {
      "Access-Control-Allow-Origin": corsOrigin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": requestedHeaders || "Content-Type, Authorization",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin",
    } : {};
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    // The existing OpenBot frontend speaks the CopilotKit v2 multi-route protocol.
    // Delegate its complete /info, agent run/connect/stop subtree to the official
    // runtime rather than approximating AG-UI events in the standalone chat API.
    if (path === "/api/copilotkit" || path.startsWith("/api/copilotkit/")) {
      if (!copilotRuntime) return json({ error: "Local CopilotKit runtime is not configured." }, 503);
      const response = await copilotRuntime(request);
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) headers.set(key, value);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    const respond = (data: unknown, status = 200) => {
      const result = json(data, status);
      const headers = new Headers(result.headers);
      for (const [key, value] of Object.entries(cors)) headers.set(key, value);
      return new Response(result.body, { status: result.status, headers });
    };

    if (path === "/" && request.method === "GET") {
      return new Response(Bun.file(new URL("./index.html", import.meta.url)), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }

    if (path === "/health" && request.method === "GET") {
      return respond({ status: "ok", service: "openbot-local-backend", model: config.modelName });
    }

    if (path === "/api/local/v1/threads" && request.method === "POST") {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const body = await request.json().catch(() => ({})) as { title?: string };
      db.query("INSERT INTO threads(id,title,created_at,updated_at) VALUES(?,?,?,?)")
        .run(id, (body.title || "New conversation").slice(0, 160), now, now);
      return respond({ id, title: body.title || "New conversation", createdAt: now }, 201);
    }

    if (path === "/api/local/v1/threads" && request.method === "GET") {
      return respond(db.query("SELECT id,title,created_at AS createdAt,updated_at AS updatedAt FROM threads ORDER BY updated_at DESC").all());
    }

    const messagesMatch = path.match(/^\/api\/local\/v1\/threads\/([^/]+)\/messages$/);
    if (messagesMatch && request.method === "GET") {
      const threadId = decodeURIComponent(messagesMatch[1]);
      const exists = db.query("SELECT id FROM threads WHERE id = ?").get(threadId);
      if (!exists) return respond({ error: "Thread not found" }, 404);
      const rows = db.query(
        "SELECT id,role,content,created_at AS createdAt FROM messages WHERE thread_id = ? ORDER BY rowid",
      ).all(threadId) as { id: string; role: "user" | "assistant"; content: string; createdAt: string }[];
      const limitValue = Number(url.searchParams.get("limit"));
      const limit = Number.isInteger(limitValue) && limitValue > 0
        ? Math.min(limitValue, 500)
        : undefined;
      const afterId = url.searchParams.get("after");
      const beforeId = url.searchParams.get("before");

      if (afterId) {
        const anchor = rows.findIndex((message) => message.id === afterId);
        if (anchor < 0) {
          return respond({ messages: rows, after: { messageId: afterId, found: false } });
        }
        const messages = rows.slice(anchor + 1, limit ? anchor + 1 + limit : undefined);
        return respond({ messages, after: { messageId: afterId, found: true } });
      }

      if (beforeId) {
        const anchor = rows.findIndex((message) => message.id === beforeId);
        if (anchor < 0) {
          return respond({ messages: [], before: { messageId: beforeId, found: false } });
        }
        const start = Math.max(0, anchor - (limit ?? anchor));
        const messages = rows.slice(start, anchor);
        return respond({
          messages,
          before: { messageId: beforeId, found: true },
          page: {
            hasOlder: start > 0,
            ...(start > 0 && messages[0] ? { olderThan: messages[0].id } : {}),
            truncated: start > 0,
          },
        });
      }

      if (limit && rows.length > limit) {
        const start = rows.length - limit;
        const messages = rows.slice(start);
        return respond({
          messages,
          page: { hasOlder: true, olderThan: messages[0]?.id, truncated: true },
        });
      }
      return respond({ messages: rows });
    }

    const memoryMatch = path.match(/^\/api\/local\/v1\/threads\/([^/]+)\/memories$/);
    if (memoryMatch && request.method === "POST") {
      const threadId = decodeURIComponent(memoryMatch[1]);
      if (!db.query("SELECT id FROM threads WHERE id = ?").get(threadId)) return respond({ error: "Thread not found" }, 404);
      const body = await request.json().catch(() => ({})) as { content?: string };
      const content = body.content?.trim();
      if (!content || content.length > 4000) return respond({ error: "Memory content must be between 1 and 4000 characters." }, 400);
      const id = crypto.randomUUID();
      db.query("INSERT INTO memories(id,scope,content,created_at) VALUES(?,'default',?,?)")
        .run(id, content, new Date().toISOString());
      return respond({ id, content }, 201);
    }

    const runMatch = path.match(/^\/api\/local\/v1\/threads\/([^/]+)\/runs$/);
    if (runMatch && request.method === "POST") {
      const threadId = decodeURIComponent(runMatch[1]);
      if (!db.query("SELECT id FROM threads WHERE id = ?").get(threadId)) return respond({ error: "Thread not found" }, 404);
      const body = await request.json().catch(() => ({})) as {
        runId?: string;
        messages?: { role?: string; content?: unknown }[];
      };
      const runId = body.runId || crypto.randomUUID();
      if (db.query("SELECT id FROM runs WHERE id = ?").get(runId)) return respond({ error: "runId already exists" }, 409);
      const userMessage = [...(body.messages ?? [])].reverse().find((message) => message.role === "user");
      const userText = extractText(userMessage?.content).trim();
      if (!userText) return respond({ error: "A non-empty user message is required." }, 400);
      if (userText.length > 20_000) return respond({ error: "User messages are limited to 20000 characters." }, 413);
      if (runId.length > 128) return respond({ error: "runId is limited to 128 characters." }, 400);

      const now = new Date().toISOString();
      const userMessageId = crypto.randomUUID();
      db.query("INSERT INTO runs(id,thread_id,status,created_at) VALUES(?,?,?,?)").run(runId, threadId, "running", now);
      db.query("INSERT INTO messages(id,thread_id,run_id,role,content,created_at) VALUES(?,?,?,?,?,?)")
        .run(userMessageId, threadId, runId, "user", userText, now);
      db.query("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId);

      const history = db.query("SELECT role,content FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT 20")
        .all(threadId).reverse() as ChatMessage[];
      const memories = findMemories(db, userText);
      const system = [
        "You are the assistant inside a self-hosted OpenBot installation.",
        "Answer helpfully and accurately. If you are uncertain, say so. Never claim to have executed a tool or changed a system unless a tool result confirms it.",
        memories.length ? "Relevant user-approved local memories:\n" + memories.map((memory) => "- " + memory.content).join("\n") : "",
      ].filter(Boolean).join("\n\n");
      const messages: ChatMessage[] = [{ role: "system", content: system }, ...history];

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          const send = (value: string) => controller.enqueue(encoder.encode(value));
          const messageId = crypto.randomUUID();
          let answer = "";
          const abortController = new AbortController();
          request.signal.addEventListener("abort", () => abortController.abort(), { once: true });
          void (async () => {
            send(event("RUN_STARTED", { threadId, runId }));
            send(event("TEXT_MESSAGE_START", { messageId, role: "assistant" }));
            try {
              for await (const delta of modelDeltas(messages, config, fetcher, abortController.signal)) {
                answer += delta;
                send(event("TEXT_MESSAGE_CONTENT", { messageId, delta }));
              }
              if (!answer.trim()) throw new Error("The local model returned no text. Check that the selected model supports Chat Completions.");
              const completedAt = new Date().toISOString();
              db.query("INSERT INTO messages(id,thread_id,run_id,role,content,created_at) VALUES(?,?,?,?,?,?)")
                .run(messageId, threadId, runId, "assistant", answer, completedAt);
              db.query("UPDATE runs SET status='completed' WHERE id=?").run(runId);
              db.query("UPDATE threads SET updated_at=? WHERE id=?").run(completedAt, threadId);
              send(event("TEXT_MESSAGE_END", { messageId }));
              send(event("RUN_FINISHED", { threadId, runId }));
            } catch (error) {
              const message = error instanceof Error ? error.message : "Unknown local model error";
              db.query("UPDATE runs SET status='failed' WHERE id=?").run(runId);
              send(event("RUN_ERROR", { message, code: "LOCAL_MODEL_ERROR" }));
            } finally {
              controller.close();
            }
          })();
        },
      });
      const headers = new Headers({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      for (const [key, value] of Object.entries(cors)) headers.set(key, value);
      return new Response(stream, { status: 200, headers });
    }

    return respond({ error: "Not found" }, 404);
  };
}

if (import.meta.main) {
  const db = openLocalDatabase();
  const runtime = createLocalCopilotRuntime({
    modelBaseUrl: DEFAULT_CONFIG.modelBaseUrl,
    modelName: DEFAULT_CONFIG.modelName,
    apiKey: DEFAULT_CONFIG.apiKey,
  }, db);
  const handler = createLocalApi(db, DEFAULT_CONFIG, fetch, runtime);
  const port = Number(process.env.LOCAL_BACKEND_PORT ?? 3210);
  const host = process.env.LOCAL_BACKEND_HOST ?? "127.0.0.1";
  Bun.serve({ port, hostname: host, fetch: handler });
  console.log(`OpenBot local backend listening on http://${host}:${port}`);
  console.log(`Model endpoint: ${DEFAULT_CONFIG.modelBaseUrl}; model: ${DEFAULT_CONFIG.modelName}`);
}
