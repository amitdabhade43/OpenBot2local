import type { Database } from "bun:sqlite";
import {
  BuiltInAgent,
  CopilotRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";

export type LocalRuntimeConfig = {
  modelBaseUrl: string;
  modelName: string;
  apiKey: string;
};

type RuntimeMessage = {
  id?: unknown;
  role?: unknown;
  content?: unknown;
};

function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (part && typeof part === "object" && "text" in part) {
        return String((part as { text?: unknown }).text ?? "");
      }
      return "";
    }).join("");
  }
  return "";
}

/** Persist the user/assistant transcript emitted by the official runtime. */
export function persistCopilotMessages(
  db: Database,
  threadId: string | undefined,
  runId: string | undefined,
  input: unknown[],
): void {
  if (!threadId) return;
  const now = new Date().toISOString();
  const messages = input.map((value) => {
    const message = (value && typeof value === "object" ? value : {}) as RuntimeMessage;
    const role = message.role;
    const content = messageText(message.content);
    if ((role !== "user" && role !== "assistant") || !content.trim()) return null;
    return {
      id: typeof message.id === "string" && message.id ? message.id : crypto.randomUUID(),
      role,
      content,
    };
  }).filter((message): message is { id: string; role: "user" | "assistant"; content: string } => message !== null);

  const firstUser = messages.find((message) => message.role === "user");
  const title = firstUser?.content.slice(0, 120) || "New conversation";
  db.query(
    "INSERT INTO threads(id,title,created_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at",
  ).run(threadId, title, now, now);

  const effectiveRunId = runId || crypto.randomUUID();
  db.query("INSERT OR IGNORE INTO runs(id,thread_id,status,created_at) VALUES(?,?,?,?)")
    .run(effectiveRunId, threadId, "completed", now);
  for (const message of messages) {
    db.query(
      "INSERT OR IGNORE INTO messages(id,thread_id,run_id,role,content,created_at) VALUES(?,?,?,?,?,?)",
    ).run(message.id, threadId, effectiveRunId, message.role, message.content, now);
  }
  db.query("UPDATE runs SET status='completed' WHERE id=?").run(effectiveRunId);
  db.query("UPDATE threads SET updated_at=? WHERE id=?").run(now, threadId);

  const last = messages.at(-1);
  if (last) {
    const conversation = db.query("SELECT id,bot_ids FROM local_conversations WHERE thread_id=?").get(threadId) as { id: string; bot_ids: string } | null;
    if (conversation) {
      const botIds = JSON.parse(conversation.bot_ids) as string[];
      const lastAt = new Date().toISOString();
      db.query("UPDATE local_conversations SET last_message=?,last_message_bot_id=?,last_message_at=?,opening=COALESCE(opening,?),updated_at=? WHERE id=?")
        .run(last.content.slice(0, 4000), last.role === "assistant" ? (botIds[0] ?? null) : null, lastAt,
          messages.find((message) => message.role === "user")?.content.slice(0, 4000) ?? null,
          lastAt, conversation.id);
    }
  }
}

/**
 * Creates the supported CopilotKit v2 multi-route runtime on the local machine.
 *
 * The runtime is self-hosted and uses the same OpenAI-compatible endpoint as the
 * standalone local chat. CopilotKit Intelligence is deliberately not configured.
 */
export type LocalCopilotRuntimeHandler = ((request: Request) => Promise<Response>) & {
  registerAgent?: (agentId: string) => void;
  unregisterAgent?: (agentId: string) => void;
};

export function createLocalCopilotRuntime(config: LocalRuntimeConfig, db?: Database): LocalCopilotRuntimeHandler {
  const baseUrl = config.modelBaseUrl.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error("LOCAL_LLM_BASE_URL must be an absolute HTTP(S) URL.");
  }
  if (!config.modelName.trim()) {
    throw new Error("LOCAL_LLM_MODEL must contain the model ID reported by the local endpoint.");
  }

  // BuiltInAgent resolves OpenAI-compatible hosts through OPENAI_BASE_URL and
  // selects Chat Completions for non-OpenAI hosts. Force chat mode explicitly:
  // Foundry Local and most local inference servers do not implement /responses.
  process.env.OPENAI_BASE_URL = baseUrl;
  process.env.OPENAI_API_KEY = config.apiKey || "local-only";
  process.env.COPILOTKIT_OPENAI_API = "chat";

  const agentFor = (bot?: {
    name: string;
    title?: string;
    roleDescription?: string;
    instructions?: string | null;
  }) => new BuiltInAgent({
    model: `openai:${config.modelName}`,
    apiKey: config.apiKey || "local-only",
    prompt: [
      "You are an assistant in a self-hosted OpenBot installation.",
      "Use only information and tools actually provided to you; do not invent tool results.",
      "Be clear about uncertainty and never claim an action succeeded unless its result confirms success.",
      ...(bot ? [
        `Your Bot identity is ${bot.name}.`,
        bot.title ? `Purpose: ${bot.title}` : "",
        bot.roleDescription ? `Role description: ${bot.roleDescription}` : "",
        bot.instructions ? `Bot-specific instructions:\n${bot.instructions}` : "",
      ] : []),
    ].filter(Boolean).join("\n\n"),
    maxSteps: 10,
  });

  const agent = agentFor();
  const agents: Record<string, BuiltInAgent> = { default: agent };
  if (db) {
    agents["personal-assistant"] = agentFor({
      name: "Personal Assistant",
      title: "Your everyday assistant",
      roleDescription: "A helpful local assistant for everyday work.",
      instructions: "Be helpful, practical, and honest. Use only capabilities actually available in this local installation.",
    });
    const localBots = db.query(
      "SELECT id,name,title,role_description AS roleDescription,instructions FROM local_bots",
    ).all() as { id: string; name: string; title: string; roleDescription: string; instructions: string | null }[];
    for (const bot of localBots) agents[bot.id] = agentFor(bot);
  }

  const runtime = new CopilotRuntime({
    agents,
    ...(db ? {
      afterRequestMiddleware: async ({ messages, threadId, runId }) => {
        persistCopilotMessages(db, threadId, runId, messages as unknown[]);
      },
    } : {}),
  });

  const handler = createCopilotRuntimeHandler({
    runtime,
    basePath: "/api/copilotkit",
    cors: true,
  }) as LocalCopilotRuntimeHandler;
  handler.registerAgent = (agentId: string) => {
    if (!db || !agentId || !/^[A-Za-z0-9_-]{1,200}$/.test(agentId)) return;
    const bot = db.query(
      "SELECT name,title,role_description AS roleDescription,instructions FROM local_bots WHERE id=?",
    ).get(agentId) as { name: string; title: string; roleDescription: string; instructions: string | null } | null;
    if (bot) agents[agentId] = agentFor(bot);
  };
  handler.unregisterAgent = (agentId: string) => {
    if (!agentId || agentId === "default" || agentId === "personal-assistant") return;
    delete agents[agentId];
  };
  return handler;
}
