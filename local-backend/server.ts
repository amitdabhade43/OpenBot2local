import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { createLocalCopilotRuntime, type LocalCopilotRuntimeHandler } from "./copilotkit-runtime";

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
      created_at TEXT NOT NULL,
      bot_id TEXT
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
    CREATE TABLE IF NOT EXISTS local_bots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      role_description TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL DEFAULT 'private',
      instructions TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS local_conversations (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE,
      bot_ids TEXT NOT NULL,
      name TEXT NOT NULL,
      summary TEXT,
      opening TEXT,
      last_message TEXT,
      last_message_bot_id TEXT,
      last_message_at TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      last_read_at TEXT,
      last_read_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS local_conversations_updated ON local_conversations(updated_at DESC);
    CREATE TABLE IF NOT EXISTS local_components (
      name TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL,
      description TEXT NOT NULL, source_json TEXT, draft_json TEXT,
      published INTEGER NOT NULL DEFAULT 1, allowed_bot_ids TEXT NOT NULL DEFAULT '[]',
      withheld_bot_ids TEXT NOT NULL DEFAULT '[]', published_at TEXT, revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  const componentColumns = db.query("PRAGMA table_info(local_components)").all() as { name: string }[];
  if (!componentColumns.some((column) => column.name === "withheld_bot_ids")) db.exec("ALTER TABLE local_components ADD COLUMN withheld_bot_ids TEXT NOT NULL DEFAULT '[]'");
  if (!componentColumns.some((column) => column.name === "published_at")) db.exec("ALTER TABLE local_components ADD COLUMN published_at TEXT");
  if (!componentColumns.some((column) => column.name === "revision")) db.exec("ALTER TABLE local_components ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
  const messageColumns = db.query("PRAGMA table_info(messages)").all() as { name: string }[];
  if (!messageColumns.some((column) => column.name === "bot_id")) db.exec("ALTER TABLE messages ADD COLUMN bot_id TEXT");
  const conversationColumns = db.query("PRAGMA table_info(local_conversations)").all() as { name: string }[];
  if (!conversationColumns.some((column) => column.name === "last_read_at")) {
    db.exec("ALTER TABLE local_conversations ADD COLUMN last_read_at TEXT");
  }
  if (!conversationColumns.some((column) => column.name === "last_read_message_id")) {
    db.exec("ALTER TABLE local_conversations ADD COLUMN last_read_message_id TEXT");
  }
  const botColumns = db.query("PRAGMA table_info(local_bots)").all() as { name: string }[];
  if (!botColumns.some((column) => column.name === "instructions")) {
    db.exec("ALTER TABLE local_bots ADD COLUMN instructions TEXT");
  }
  return db;
}

function localBot(input: {
  id: string; name: string; title: string; roleDescription: string; visibility: string;
  systemOwned?: boolean; mine?: boolean; canManage?: boolean; instructions?: string;
  packageBotId?: string | null; builtIn?: boolean;
}) {
  const systemOwned = input.systemOwned === true;
  return {
    id: input.id, name: input.name, title: input.title, roleDescription: input.roleDescription,
    avatarSeed: input.id, visibility: input.visibility, hidden: false, pinned: false, systemOwned,
    ...(input.packageBotId ? { packageBotId: input.packageBotId } : {}),
    ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
    endpoint: null, hasAuth: false, hasCallbackToken: false, isolated: false,
    canManage: input.canManage ?? !systemOwned, mine: input.mine ?? !systemOwned,
    assignedToMe: false, builtIn: input.builtIn ?? true, runsOnOpenBotModel: true,
    keyFromOpenBot: true, isolationActive: false, isolationOffReason: null,
  };
}

type LocalBotRow = { id: string; name: string; title: string; roleDescription: string; visibility: string; instructions?: string | null };
function localBots(db: Database): ReturnType<typeof localBot>[] {
  const rows = db.query("SELECT id,name,title,role_description AS roleDescription,visibility,instructions FROM local_bots ORDER BY created_at ASC,id ASC").all() as LocalBotRow[];
  return [
    localBot({
      id: "personal-assistant", name: "Personal Assistant", title: "Your everyday assistant",
      roleDescription: "A helpful local assistant for everyday work.", visibility: "private",
      systemOwned: true, mine: false, canManage: true, packageBotId: "personal-assistant",
      instructions: "You are the user's personal assistant. Be helpful, practical, and honest. Use only capabilities actually available in this local installation.",
    }),
    ...rows.map((row) => localBot({
      id: row.id,
      name: row.name,
      title: row.title,
      roleDescription: row.roleDescription,
      visibility: row.visibility,
      ...(typeof row.instructions === "string" ? { instructions: row.instructions } : {}),
    })),
  ];
}

type LocalConversationRow = {
  id: string; threadId: string; botIds: string; name: string; summary: string | null;
  opening: string | null; lastMessage: string | null; lastMessageBotId: string | null;
  lastMessageAt: string | null; pinned: number; lastReadAt: string | null; lastReadMessageId: string | null; createdAt: string; updatedAt: string;
};
function localConversation(row: LocalConversationRow, active = true) {
  return { id: row.id, name: row.name, botIds: JSON.parse(row.botIds) as string[],
    threadId: row.threadId, active, lastMessageAt: row.lastMessageAt, work: [] };
}
function localConversationSummary(row: LocalConversationRow, active = true) {
  return { ...localConversation(row, active), summary: row.summary, opening: row.opening,
    lastMessage: row.lastMessage, lastMessageBotId: row.lastMessageBotId,
    createdAt: row.createdAt, pinned: row.pinned === 1, lastReadAt: row.lastReadAt,
    lastReadMessageId: row.lastReadMessageId,
    canRename: true, task: false, work: [] };
}
function getLocalConversation(db: Database, id: string): LocalConversationRow | null {
  return (db.query("SELECT id,thread_id AS threadId,bot_ids AS botIds,name,summary,opening,last_message AS lastMessage,last_message_bot_id AS lastMessageBotId,last_message_at AS lastMessageAt,pinned,last_read_at AS lastReadAt,last_read_message_id AS lastReadMessageId,created_at AS createdAt,updated_at AS updatedAt FROM local_conversations WHERE id=?").get(id) as LocalConversationRow | null) ?? null;
}

function componentResponse(row: Record<string, unknown>) {
  const draft = typeof row.draft_json === "string" ? JSON.parse(row.draft_json) as Record<string, unknown> : null;
  const sourceDraft = draft?.source && typeof draft.source === "object" ? draft.source as Record<string, unknown> : null;
  const publishedSource = typeof row.source_json === "string" ? JSON.parse(row.source_json) as Record<string, unknown> : null;
  const source = publishedSource ? { html: publishedSource.html ?? "", css: publishedSource.css ?? "", jsFunctions: publishedSource.jsFunctions ?? "", argumentSchema: publishedSource.argumentSchema ?? {}, revision: Number(row.revision ?? 1) } : null;
  return {
    name: row.name, title: row.title, kind: row.kind, published: Number(row.published) === 1,
    publishedAt: row.published_at ?? null, description: row.description ?? null, source,
    draft: draft ? { title: draft.title ?? row.title, description: draft.description ?? row.description ?? "", source: sourceDraft } : null,
    hasUnpublishedChanges: !!draft && (draft.title !== row.title || draft.description !== row.description || JSON.stringify(draft.source ?? null) !== JSON.stringify(publishedSource ?? null)),
    withheldFrom: typeof row.withheld_bot_ids === "string" ? JSON.parse(row.withheld_bot_ids) : [],
    functions: [], updatedBy: null, updatedAt: row.updated_at,
  };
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
  copilotRuntime?: LocalCopilotRuntimeHandler,
) {
  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const corsOrigin = request.headers.get("origin") ?? "";
    const allowedOrigins = new Set(["http://localhost:3010", "http://127.0.0.1:3010"]);
    const requestedHeaders = request.headers.get("access-control-request-headers");
    const cors: Record<string, string> = corsOrigin && allowedOrigins.has(corsOrigin) ? {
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

    // Personal-edition bootstrap endpoints. These match the existing OpenBot frontend's
    // generated REST client paths; no hosted sign-in or Intelligence service is involved.
    const deploymentMatch = path.match(/^\/api\/v2\/organizations\/([^/]+)\/deployment$/);
    if (deploymentMatch && request.method === "GET") {
      if (decodeURIComponent(deploymentMatch[1]) !== "default") return respond({ error: "Organization not found", code: "ORGANIZATION_NOT_FOUND" }, 404);
      return respond({
        edition: "personal",
        localEvaluation: true,
        generativeUi: true,
        selfHostBanner: false,
        transcription: false,
        voice: false,
        durableHistory: true,
        authProviders: [],
        ssoConfigured: false,
        ssoRequired: false,
        builtInBots: true,
        isolatedBots: false,
        botComputers: false,
        bugReports: false,
        api: ["v2"],
        firstRunInCreate: false,
        conversationBotChange: false,
        partialBotChanges: true,
        runStop: true,
        learning: false,
        sharedConversations: false,
        partialComponentDraftChanges: true,
        attachmentLimits: { imageBytes: 10_485_760, documentBytes: 10_485_760, fileBytes: 10_485_760 },
      });
    }

    const personMatch = path.match(/^\/api\/v2\/organizations\/([^/]+)\/people\/([^/]+)$/);
    if (personMatch && request.method === "GET") {
      const organizationId = decodeURIComponent(personMatch[1]);
      const personId = decodeURIComponent(personMatch[2]);
      if (organizationId !== "default" || (personId !== "me" && personId !== "local-user")) return respond({ error: "Person not found", code: "PERSON_NOT_FOUND" }, 404);
      const email = process.env.LOCAL_PERSON_EMAIL ?? "local@openbot.invalid";
      const name = process.env.LOCAL_PERSON_NAME ?? "Local User";
      return respond({
        person: {
          id: "local-user",
          email,
          name,
          image: null,
          role: "owner",
          needsName: false,
          onboarding: null,
          providers: [],
          lastSignedInAt: null,
          revoked: false,
          configuredAdmin: true,
        },
        openbotVersion: null,
      });
    }

    const botsMatch = path.match(/^\/api\/v2\/organizations\/([^/]+)\/bots$/);
    if (botsMatch && (request.method === "GET" || request.method === "POST")) {
      if (decodeURIComponent(botsMatch[1]) !== "default") return respond({ error: "Organization not found", code: "ORGANIZATION_NOT_FOUND" }, 404);
      if (request.method === "POST") {
        const body = await request.json().catch(() => null) as { name?: string; title?: string; roleDescription?: string; visibility?: string; instructions?: string } | null;
        const name = body?.name?.trim();
        const title = body?.title?.trim() ?? "";
        const roleDescription = body?.roleDescription?.trim() ?? "";
        const instructions = body?.instructions?.trim() ?? "";
        const visibility = body?.visibility ?? "private";
        if (!name || name.length > 100 || title.length > 200 || roleDescription.length > 20_000 || instructions.length > 20_000 || !["private", "public"].includes(visibility)) {
          return respond({ error: "A valid Bot name, title, role description and visibility are required.", code: "INVALID_BOT" }, 400);
        }
        const id = "agent_" + crypto.randomUUID();
        db.query("INSERT INTO local_bots(id,name,title,role_description,visibility,instructions,created_at) VALUES(?,?,?,?,?,?,?)")
          .run(id, name, title, roleDescription, visibility, instructions || null, new Date().toISOString());
        copilotRuntime?.registerAgent?.(id);
        return respond({ bot: localBot({ id, name, title, roleDescription, visibility, instructions }) }, 201);
      }
      const search = (url.searchParams.get("search") ?? "").trim().toLowerCase();
      const hidden = url.searchParams.get("hidden") === "true";
      const group = url.searchParams.get("group");
      const bots = localBots(db).filter((bot) => {
        if (hidden) return false;
        if (group === "mine" && !bot.mine) return false;
        if (group === "included" && !bot.systemOwned) return false;
        if (group === "shared" || group === "pinned") return false;
        return !search || (bot.name + " " + bot.title).toLowerCase().includes(search);
      });
      return respond({ bots, nextCursor: null });
    }

    const botDetail = path.match(/^\/api\/v2\/organizations\/([^/]+)\/bots\/([^/]+)$/);
    if (botDetail && ["GET", "PATCH", "DELETE"].includes(request.method)) {
      if (decodeURIComponent(botDetail[1]) !== "default") return respond({ error: "Organization not found", code: "ORGANIZATION_NOT_FOUND" }, 404);
      const botId = decodeURIComponent(botDetail[2]);
      const bot = localBots(db).find((candidate) => candidate.id === botId);
      if (!bot) return respond({ error: "Bot not found", code: "BOT_NOT_FOUND" }, 404);
      if (request.method === "GET") return respond({ bot });
      if (bot.systemOwned) return respond({ error: "Bots included with OpenBot cannot be changed or deleted.", code: "BOT_FORBIDDEN" }, 403);
      if (request.method === "DELETE") {
        db.query("DELETE FROM local_bots WHERE id=?").run(botId);
        copilotRuntime?.unregisterAgent?.(botId);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", ...cors } });
      }
      const body = await request.json().catch(() => null) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length === 0) {
        return respond({ error: "A non-empty Bot update object is required.", code: "INVALID_BOT" }, 400);
      }
      const allowed = new Set(["name", "title", "roleDescription", "visibility", "instructions"]);
      const unsupported = Object.keys(body).filter((key) => !allowed.has(key));
      if (unsupported.length) {
        return respond({ error: "This local backend does not yet support these Bot settings: " + unsupported.join(", "), code: "LOCAL_BOT_FIELD_NOT_SUPPORTED" }, 501);
      }
      const updates: { column: string; value: string }[] = [];
      if ("name" in body) {
        if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 80) return respond({ error: "Bot name must be 1 to 80 characters.", code: "INVALID_BOT" }, 400);
        updates.push({ column: "name", value: body.name.trim() });
      }
      if ("title" in body) {
        if (typeof body.title !== "string" || body.title.trim().length > 120) return respond({ error: "Bot title must be at most 120 characters.", code: "INVALID_BOT" }, 400);
        updates.push({ column: "title", value: body.title.trim() });
      }
      if ("roleDescription" in body) {
        if (typeof body.roleDescription !== "string" || !body.roleDescription.trim() || body.roleDescription.trim().length > 5000) return respond({ error: "Bot role description must be 1 to 5000 characters.", code: "INVALID_BOT" }, 400);
        updates.push({ column: "role_description", value: body.roleDescription.trim() });
      }
      if ("visibility" in body) {
        if (body.visibility !== "private" && body.visibility !== "public") return respond({ error: "Bot visibility must be private or public.", code: "INVALID_BOT" }, 400);
        updates.push({ column: "visibility", value: body.visibility });
      }
      if ("instructions" in body) {
        if (typeof body.instructions !== "string" || body.instructions.length > 20_000) return respond({ error: "Bot instructions must be text of at most 20000 characters.", code: "INVALID_BOT" }, 400);
        updates.push({ column: "instructions", value: body.instructions.trim() });
      }
      const assignments = updates.map((item) => item.column + "=?").join(",");
      db.query("UPDATE local_bots SET " + assignments + " WHERE id=?").run(...updates.map((item) => item.value), botId);
      copilotRuntime?.registerAgent?.(botId);
      const updated = localBots(db).find((candidate) => candidate.id === botId);
      return updated ? respond({ bot: updated }) : respond({ error: "Bot not found", code: "BOT_NOT_FOUND" }, 404);
    }

    const organizationConversations = path.match(/^\/api\/v2\/organizations\/([^/]+)\/conversations$/);
    if (organizationConversations && (request.method === "GET" || request.method === "POST")) {
      if (decodeURIComponent(organizationConversations[1]) !== "default") return respond({ error: "Organization not found", code: "ORGANIZATION_NOT_FOUND" }, 404);
      if (request.method === "POST") {
        const body = await request.json().catch(() => null) as { botIds?: unknown; group?: boolean; run?: unknown } | null;
        const requested = Array.isArray(body?.botIds) ? body.botIds : [];
        if (requested.length < 1 || requested.length > 8 || requested.some((id) => typeof id !== "string" || !id.trim()) ||
            new Set(requested).size !== requested.length || body?.run !== undefined) {
          return respond({ error: "A conversation must contain 1 to 8 distinct Bot IDs; first-run payloads are not supported.", code: "INVALID_CONVERSATION" }, 400);
        }
        const botIds = requested as string[];
        const availableBots = localBots(db);
        const selectedBots = botIds.map((id) => availableBots.find((candidate) => candidate.id === id));
        if (selectedBots.some((item) => !item)) return respond({ error: "One or more Bots were not found.", code: "BOT_NOT_FOUND" }, 404);
        const bot = selectedBots[0]!;
        const id = "conversation_" + crypto.randomUUID();
        const threadId = crypto.randomUUID();
        const now = new Date().toISOString();
        db.query("INSERT INTO threads(id,title,created_at,updated_at) VALUES(?,?,?,?)").run(threadId, "New conversation", now, now);
        const conversationName = selectedBots.map((item) => item!.name).join(" + ").slice(0, 160);
        db.query("INSERT INTO local_conversations(id,thread_id,bot_ids,name,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(id, threadId, JSON.stringify(botIds), conversationName, now, now);
        const row = getLocalConversation(db, id);
        if (!row) return respond({ error: "Conversation could not be created.", code: "LOCAL_STORAGE_ERROR" }, 500);
        return respond({ conversation: localConversation(row) }, 201);
      }
      const botId = url.searchParams.get("botId");
      const query = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const requestedLimit = Number(url.searchParams.get("limit") ?? 50);
      const limit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 200) : 50;
      let rows = db.query("SELECT id,thread_id AS threadId,bot_ids AS botIds,name,summary,opening,last_message AS lastMessage,last_message_bot_id AS lastMessageBotId,last_message_at AS lastMessageAt,pinned,last_read_at AS lastReadAt,last_read_message_id AS lastReadMessageId,created_at AS createdAt,updated_at AS updatedAt FROM local_conversations ORDER BY pinned DESC,updated_at DESC,id DESC").all() as LocalConversationRow[];
      if (botId) rows = rows.filter((row) => (JSON.parse(row.botIds) as string[]).includes(botId));
      if (query) rows = rows.filter((row) => [row.name,row.summary ?? "",row.opening ?? "",row.lastMessage ?? ""].join(" ").toLowerCase().includes(query));
      const availableBotIds = new Set(localBots(db).map((bot) => bot.id));
      return respond({ conversations: rows.slice(0, limit).map((row) => localConversationSummary(row, (JSON.parse(row.botIds) as string[]).every((id) => availableBotIds.has(id)))), nextCursor: null });
    }

    const conversationDetail = path.match(/^\/api\/v2\/organizations\/([^/]+)\/conversations\/([^/]+)$/);
    if (conversationDetail && ["GET", "PATCH", "DELETE"].includes(request.method)) {
      if (decodeURIComponent(conversationDetail[1]) !== "default") return respond({ error: "Organization not found", code: "ORGANIZATION_NOT_FOUND" }, 404);
      const conversationId = decodeURIComponent(conversationDetail[2]);
      const row = getLocalConversation(db, conversationId);
      if (request.method === "DELETE") {
        if (row && url.searchParams.get("discardFailedStart") === "true") {
          const count = db.query("SELECT COUNT(*) AS count FROM messages WHERE thread_id=?").get(row.threadId) as { count: number };
          if (count.count > 0) return respond({ error: "Only a conversation whose first message failed to send can be discarded.", code: "CONVERSATION_CONFLICT" }, 409);
        }
        if (row) db.query("DELETE FROM threads WHERE id=?").run(row.threadId);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", ...cors } });
      }
      if (!row) return respond({ error: "Conversation not found", code: "CONVERSATION_NOT_FOUND" }, 404);
      if (request.method === "GET") {
        const availableBotIds = new Set(localBots(db).map((bot) => bot.id));
        const active = (JSON.parse(row.botIds) as string[]).every((id) => availableBotIds.has(id));
        return respond({ conversation: localConversation(row, active) });
      }
      const body = await request.json().catch(() => null) as Record<string, unknown> | null;
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length === 0) {
        return respond({ error: "A non-empty conversation update object is required.", code: "INVALID_REQUEST" }, 400);
      }
      const keys = Object.keys(body);
      if (keys.some((key) => !["title", "pinned", "botId"].includes(key))) {
        return respond({ error: "The conversation update contains an unsupported field.", code: "INVALID_REQUEST" }, 400);
      }
      if ("botId" in body) {
        return respond({ error: "Changing the Bot of an existing conversation is not enabled in this local deployment.", code: "CONVERSATION_CONFLICT" }, 409);
      }
      const changed: Record<string, unknown> = {};
      const now = new Date().toISOString();
      if ("title" in body) {
        if (body.title !== null && typeof body.title !== "string") return respond({ error: "Conversation title must be text or null.", code: "INVALID_REQUEST" }, 400);
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if ([...title].length > 80 || /[\r\n]/.test(title)) return respond({ error: "Conversation title must be one line and at most 80 characters.", code: "INVALID_REQUEST" }, 400);
        const summary = title || null;
        db.query("UPDATE local_conversations SET summary=?,updated_at=? WHERE id=?").run(summary, now, conversationId);
        changed.summary = summary;
      }
      if ("pinned" in body) {
        if (typeof body.pinned !== "boolean") return respond({ error: "pinned must be a boolean.", code: "INVALID_REQUEST" }, 400);
        db.query("UPDATE local_conversations SET pinned=?,updated_at=? WHERE id=?").run(body.pinned ? 1 : 0, now, conversationId);
        changed.pinned = body.pinned;
      }
      return respond(changed);
    }

    const markRead = path.match(/^\/api\/v2\/organizations\/([^/]+)\/conversations\/([^/]+)\/mark-read$/);
    if (markRead && request.method === "POST") {
      if (decodeURIComponent(markRead[1]) !== "default") return respond({ error: "Organization not found", code: "ORGANIZATION_NOT_FOUND" }, 404);
      const row = getLocalConversation(db, decodeURIComponent(markRead[2]));
      if (!row) return respond({ error: "Conversation not found", code: "CONVERSATION_NOT_FOUND" }, 404);
      const body = await request.json().catch(() => ({})) as { messageId?: unknown };
      const messageId = typeof body.messageId === "string" && body.messageId.length > 0 && body.messageId.length <= 500 ? body.messageId : null;
      if (body.messageId !== undefined && messageId === null) return respond({ error: "messageId must be a non-empty string of at most 500 characters.", code: "INVALID_REQUEST" }, 400);
      if (messageId && !db.query("SELECT id FROM messages WHERE id=? AND thread_id=?").get(messageId, row.threadId)) {
        return respond({ error: "Message not found in this conversation.", code: "MESSAGE_NOT_FOUND" }, 404);
      }
      db.query("UPDATE local_conversations SET last_read_at=?,last_read_message_id=?,updated_at=? WHERE id=?")
        .run(new Date().toISOString(), messageId, new Date().toISOString(), row.id);
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", ...cors } });
    }

    const threadCreate = path.match(/^\/api\/v2\/organizations\/([^/]+)\/conversation-threads$/);
    if (threadCreate && request.method === "POST") {
      if (decodeURIComponent(threadCreate[1]) !== "default") return respond({ error: "Organization not found", code: "ORGANIZATION_NOT_FOUND" }, 404);
      const threadId = crypto.randomUUID();
      const now = new Date().toISOString();
      db.query("INSERT INTO threads(id,title,created_at,updated_at) VALUES(?,?,?,?)").run(threadId, "New conversation", now, now);
      return respond({ threadId });
    }

    const threadStatus = path.match(/^\/api\/v2\/organizations\/([^/]+)\/conversation-threads\/([^/]+)$/);
    if (threadStatus && request.method === "GET") {
      if (decodeURIComponent(threadStatus[1]) !== "default") return respond({ error: "Organization not found", code: "ORGANIZATION_NOT_FOUND" }, 404);
      const threadId = decodeURIComponent(threadStatus[2]);
      return respond({ known: !!db.query("SELECT id FROM threads WHERE id=?").get(threadId) });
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
        "SELECT id,role,content,created_at AS createdAt,bot_id AS botId FROM messages WHERE thread_id = ? ORDER BY rowid",
      ).all(threadId) as { id: string; role: "user" | "assistant"; content: string; createdAt: string; botId: string | null }[];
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
        const messages = rows.slice(anchor + 1);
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

    const componentsPath = path.match(/^\/api\/v2\/organizations\/([^/]+)\/components(?:\/([^/]+)(?:\/(draft|publish|unpublish|functions))?)?$/);
    if (componentsPath && decodeURIComponent(componentsPath[1]) === "default") {
      const name = componentsPath[2] ? decodeURIComponent(componentsPath[2]) : null;
      const action = componentsPath[3] ?? null;
      if (path.endsWith("/components/announce") && request.method === "POST") {
        const body = await request.json().catch(() => null) as { components?: unknown } | null;
        if (!Array.isArray(body?.components) || body.components.length > 200) return respond({ error: "components must be an array of at most 200 entries.", code: "INVALID_COMPONENT" }, 400);
        const added: unknown[] = [];
        for (const item of body.components) {
          if (!item || typeof item !== "object") return respond({ error: "Invalid component announcement.", code: "INVALID_COMPONENT" }, 400);
          const value = item as Record<string, unknown>;
          if (typeof value.name !== "string" || !/^[a-z][A-Za-z0-9]{1,79}$/.test(value.name) ||
              typeof value.title !== "string" || !value.title.trim() || value.title.length > 120 ||
              typeof value.kind !== "string" || !["chart", "card", "decision", "playground"].includes(value.kind) || typeof value.description !== "string" || !value.description.trim() || value.description.length > 4000)
            return respond({ error: "Each component requires a valid name, title, chart/card kind and description.", code: "INVALID_COMPONENT" }, 400);
          const existing = db.query("SELECT name FROM local_components WHERE name=?").get(value.name);
          if (existing) continue;
          const now = new Date().toISOString();
          db.query("INSERT INTO local_components(name,title,kind,description,published,allowed_bot_ids,published_at,draft_json,created_at,updated_at) VALUES(?,?,?,?,1,'[]',?,?,?,?)")
            .run(value.name, value.title.trim(), value.kind, value.description.trim(), now, JSON.stringify({ title: value.title.trim(), description: value.description.trim(), source: null }), now, now);
          added.push(value.name);
        }
        return respond({ added });
      }
      if (!name && request.method === "GET") {
        const kind = url.searchParams.get("kind");
        const view = url.searchParams.get("view");
        let rows = db.query("SELECT * FROM local_components ORDER BY kind,title,name").all() as Record<string, unknown>[];
        if (kind) rows = rows.filter((row) => row.kind === kind);
        const components = rows.map((row) => {
          const component = componentResponse(row);
          if (view === "summary") return { ...component, source: null, draft: null };
          if (view === "published") return { ...component, draft: null };
          return component;
        });
        return respond({ components, nextCursor: null });
      }
      if (name && !action && request.method === "GET") {
        const row = db.query("SELECT * FROM local_components WHERE name=?").get(name) as Record<string, unknown> | null;
        if (!row) return respond({ error: "Component not found.", code: "COMPONENT_NOT_FOUND" }, 404);
        return respond({ component: componentResponse(row) });
      }
      if (name && action === "functions" && request.method === "GET") {
        const component = db.query("SELECT name FROM local_components WHERE name=?").get(name);
        if (!component) return respond({ error: "Component not found.", code: "COMPONENT_NOT_FOUND" }, 404);
        return respond({ functions: [], nextCursor: null });
      }
      if (name && !action && request.method === "DELETE") {
        const component = db.query("SELECT kind FROM local_components WHERE name=?").get(name) as { kind: string } | null;
        if (!component) return respond({ error: "Component not found.", code: "COMPONENT_NOT_FOUND" }, 404);
        if (component.kind !== "playground") return respond({ error: "Components shipped with OpenBot cannot be deleted.", code: "COMPONENT_CONFLICT" }, 409);
        db.query("DELETE FROM local_components WHERE name=?").run(name);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", ...cors } });
      }
      if (name && action === "draft" && ["PUT", "PATCH"].includes(request.method)) {
        const body = await request.json().catch(() => null) as Record<string, unknown> | null;
        if (!body || !Object.keys(body).length || Object.keys(body).some((key) => !["title", "description", "source"].includes(key)) ||
            ("title" in body && (typeof body.title !== "string" || !body.title.trim() || body.title.length > 120)) ||
            ("description" in body && (typeof body.description !== "string" || !body.description.trim() || body.description.length > 4000)) ||
            ("source" in body && (!body.source || typeof body.source !== "object" || JSON.stringify(body.source).length > 100000)))
          return respond({ error: "Invalid component draft.", code: "INVALID_COMPONENT" }, 400);
        const current = db.query("SELECT title,description,kind,draft_json AS draft FROM local_components WHERE name=?").get(name) as { title: string; description: string; kind: string; draft: string | null } | null;
        if (!current) {
          const source = body.source as Record<string, unknown> | undefined;
          const validSource = !!source && typeof source.html === "string" && typeof source.css === "string" &&
            typeof source.jsFunctions === "string" && !!source.argumentSchema && typeof source.argumentSchema === "object" &&
            !!source.sampleArguments && typeof source.sampleArguments === "object";
          if (!/^custom_[a-z0-9_]{1,80}$/.test(name) || typeof body.title !== "string" || !body.title.trim() ||
              typeof body.description !== "string" || body.description.length > 4000 || !validSource)
            return respond({ error: "A new Playground component needs a custom_ name, title, description and valid source.", code: "INVALID_COMPONENT" }, 400);
          const now = new Date().toISOString();
          db.query("INSERT INTO local_components(name,title,kind,description,published,draft_json,created_at,updated_at) VALUES(?,?,'playground','',0,?,?,?)")
            .run(name, body.title.trim(), JSON.stringify({ title: body.title.trim(), description: body.description, source }), now, now);
          const created = db.query("SELECT * FROM local_components WHERE name=?").get(name) as Record<string, unknown>;
          return respond({ component: componentResponse(created) }, 200);
        }
        if (current.kind !== "playground" && (("title" in body && body.title !== current.title) || ("source" in body && body.source !== null)))
          return respond({ error: "A component shipped with OpenBot can only change its description.", code: "INVALID_COMPONENT" }, 400);
        const draft = { ...(current.draft ? JSON.parse(current.draft) : {}), ...body };
        db.query("UPDATE local_components SET draft_json=?,updated_at=? WHERE name=?").run(JSON.stringify(draft), new Date().toISOString(), name);
        const row = db.query("SELECT * FROM local_components WHERE name=?").get(name) as Record<string, unknown>;
        return respond({ component: componentResponse(row) });
      }
      if (name && action === "unpublish" && request.method === "POST") {
        const current = db.query("SELECT * FROM local_components WHERE name=?").get(name) as Record<string, unknown> | null;
        if (!current) return respond({ error: "Component not found.", code: "COMPONENT_NOT_FOUND" }, 404);
        db.query("UPDATE local_components SET published=0,updated_at=? WHERE name=?").run(new Date().toISOString(), name);
        const row = db.query("SELECT * FROM local_components WHERE name=?").get(name) as Record<string, unknown>;
        return respond({ component: componentResponse(row) });
      }
      if (name && action === "publish" && request.method === "POST") {
        const current = db.query("SELECT title,description,kind,draft_json AS draft FROM local_components WHERE name=?").get(name) as { title: string; description: string; kind: string; draft: string | null } | null;
        if (!current) return respond({ error: "Component not found.", code: "COMPONENT_NOT_FOUND" }, 404);
        if (!current.draft) return respond({ error: "Save a draft before publishing.", code: "COMPONENT_DRAFT_REQUIRED" }, 409);
        const draft = JSON.parse(current.draft) as { title?: string; description?: string; source?: { html?: unknown; css?: unknown; jsFunctions?: unknown; argumentSchema?: unknown } | null };
        if (current.kind === "playground" && (!draft.title?.trim() || !draft.description?.trim() || !draft.source ||
            typeof draft.source.html !== "string" || !draft.source.html.trim() || typeof draft.source.css !== "string" ||
            typeof draft.source.jsFunctions !== "string" || !draft.source.argumentSchema || typeof draft.source.argumentSchema !== "object"))
          return respond({ error: "A Playground component needs a title, description and valid HTML source before publishing.", code: "INVALID_COMPONENT" }, 400);
        db.query("UPDATE local_components SET title=?,description=?,source_json=?,draft_json=NULL,published=1,published_at=?,revision=revision+1,updated_at=? WHERE name=?")
          .run(draft.title ?? current.title, draft.description ?? current.description, draft.source ? JSON.stringify(draft.source) : null, new Date().toISOString(), new Date().toISOString(), name);
        const row = db.query("SELECT * FROM local_components WHERE name=?").get(name) as Record<string, unknown>;
        return respond({ component: componentResponse(row) });
      }
    }
    const botComponents = path.match(/^\/api\/v2\/organizations\/([^/]+)\/bots\/([^/]+)\/components(?:\/([^/]+)(?:\/(check|call))?)?$/);
    if (botComponents && decodeURIComponent(botComponents[1]) === "default") {
      const botId = decodeURIComponent(botComponents[2]);
      const botExists = localBots(db).some((bot) => bot.id === botId);
      if (!botExists) return respond({ error: "Bot not found.", code: "BOT_NOT_FOUND" }, 404);
      const componentName = botComponents[3] ? decodeURIComponent(botComponents[3]) : null;
      const action = botComponents[4] ?? null;
      if (!componentName && request.method === "GET") {
        const rows = db.query("SELECT name,description,withheld_bot_ids AS withheld FROM local_components WHERE published=1 ORDER BY name").all() as { name: string; description: string; withheld: string }[];
        return respond({ components: rows.filter((row) => !(JSON.parse(row.withheld) as string[]).includes(botId)).map(({ name, description }) => ({ name, description })), nextCursor: null });
      }
      if (componentName && !action && ["PUT", "DELETE"].includes(request.method)) {
        const row = db.query("SELECT withheld_bot_ids AS withheld FROM local_components WHERE name=?").get(componentName) as { withheld: string } | null;
        if (!row) return respond({ error: "Component not found.", code: "COMPONENT_NOT_FOUND" }, 404);
        const withheld = new Set(JSON.parse(row.withheld) as string[]);
        if (request.method === "DELETE") withheld.add(botId); else withheld.delete(botId);
        db.query("UPDATE local_components SET withheld_bot_ids=?,updated_at=? WHERE name=?").run(JSON.stringify([...withheld]), new Date().toISOString(), componentName);
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", ...cors } });
      }
      if (componentName && action === "check" && request.method === "POST") {
        const row = db.query("SELECT published,withheld_bot_ids AS withheld FROM local_components WHERE name=?").get(componentName) as { published: number; withheld: string } | null;
        const blocked = !row || row.published !== 1 || (JSON.parse(row.withheld) as string[]).includes(botId);
        const body = await request.json().catch(() => ({})) as { functions?: unknown };
        const functions = Array.isArray(body.functions) ? body.functions : [];
        const allowed = !blocked && functions.length === 0;
        return respond({ allowed, reason: allowed ? null : !row || row.published !== 1 ? "This component is not published." : blocked ? "This Bot is not allowed to draw this component." : "This local installation has no approved data functions for this component." });
      }
      if (componentName && action === "call" && request.method === "POST") {
        const row = db.query("SELECT published,withheld_bot_ids AS withheld FROM local_components WHERE name=?").get(componentName) as { published: number; withheld: string } | null;
        const blocked = !row || row.published !== 1 || (JSON.parse(row.withheld) as string[]).includes(botId);
        return respond({ allowed: false, data: null, reason: blocked ? "This Bot cannot access this component." : "This local installation does not expose component data functions." });
      }
    }
    if (componentsPath) return respond({ error: "Organization not found.", code: "ORGANIZATION_NOT_FOUND" }, 404);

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

      const conversation = db.query("SELECT bot_ids AS botIds FROM local_conversations WHERE thread_id=?").get(threadId) as { botIds: string } | null;
      const selectedBotIds = conversation ? JSON.parse(conversation.botIds) as string[] : ["personal-assistant"];
      const availableBots = localBots(db);
      const selectedBots = selectedBotIds.map((id) => availableBots.find((bot) => bot.id === id));
      if (!selectedBots.length || selectedBots.some((bot) => !bot)) {
        db.query("UPDATE runs SET status='failed' WHERE id=?").run(runId);
        return respond({ error: "One or more Bots in this conversation no longer exist.", code: "BOT_NOT_FOUND" }, 409);
      }
      const history = db.query("SELECT role,content FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT 20")
        .all(threadId).reverse() as ChatMessage[];
      const memories = findMemories(db, userText);
      const sharedContext = [
        "This is a local multi-Bot conversation. Bots take turns in the stored order.",
        "Answer helpfully and accurately. State uncertainty. Never claim an action was performed unless an actual tool result confirms it.",
        memories.length ? "Relevant user-approved local memories:\n" + memories.map((memory) => "- " + memory.content).join("\n") : "",
      ].filter(Boolean).join("\n\n");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          let closed = false;
          const send = (value: string) => { if (!closed) controller.enqueue(encoder.encode(value)); };
          const abortController = new AbortController();
          request.signal.addEventListener("abort", () => abortController.abort(), { once: true });
          void (async () => {
            send(event("RUN_STARTED", { threadId, runId, botIds: selectedBotIds }));
            try {
              let transcript = [...history];
              for (let index = 0; index < selectedBots.length; index++) {
                const bot = selectedBots[index]!;
                if (abortController.signal.aborted) throw new DOMException("Run cancelled", "AbortError");
                const messageId = crypto.randomUUID();
                let answer = "";
                const system = [
                  sharedContext,
                  `You are Bot "${bot.name}" in this conversation.`,
                  bot.title ? `Purpose: ${bot.title}` : "",
                  bot.roleDescription ? `Role: ${bot.roleDescription}` : "",
                  bot.instructions ? `Bot-specific instructions:\n${bot.instructions}` : "",
                  index > 0 ? "Build on previous Bots' answers. Add distinct expertise; avoid repeating them." : "Provide the first response to the user's request.",
                  "Do not invent delegation, tool execution, or results.",
                ].filter(Boolean).join("\n\n");
                send(event("TEXT_MESSAGE_START", { messageId, role: "assistant", botId: bot.id, botName: bot.name, sequence: index }));
                for await (const delta of modelDeltas([{ role: "system", content: system }, ...transcript], config, fetcher, abortController.signal)) {
                  answer += delta;
                  send(event("TEXT_MESSAGE_CONTENT", { messageId, delta, botId: bot.id }));
                }
                if (!answer.trim()) throw new Error(`Bot "${bot.name}" returned no text. Check Chat Completions support.`);
                const completedAt = new Date().toISOString();
                db.query("INSERT INTO messages(id,thread_id,run_id,role,content,created_at,bot_id) VALUES(?,?,?,?,?,?,?)")
                  .run(messageId, threadId, runId, "assistant", answer, completedAt, bot.id);
                db.query("UPDATE local_conversations SET last_message=?,last_message_bot_id=?,last_message_at=?,updated_at=? WHERE thread_id=?")
                  .run(answer.slice(0, 4000), bot.id, completedAt, completedAt, threadId);
                transcript = [...transcript, { role: "assistant", content: answer }];
                send(event("TEXT_MESSAGE_END", { messageId, botId: bot.id }));
              }
              const completedAt = new Date().toISOString();
              db.query("UPDATE runs SET status='completed' WHERE id=?").run(runId);
              db.query("UPDATE threads SET updated_at=? WHERE id=?").run(completedAt, threadId);
              send(event("RUN_FINISHED", { threadId, runId, botIds: selectedBotIds }));
            } catch (error) {
              const message = error instanceof Error ? error.message : "Unknown local model error";
              db.query("UPDATE runs SET status='failed' WHERE id=?").run(runId);
              send(event("RUN_ERROR", { message, code: error instanceof DOMException && error.name === "AbortError" ? "RUN_CANCELLED" : "LOCAL_MODEL_ERROR" }));
            } finally {
              closed = true;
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
