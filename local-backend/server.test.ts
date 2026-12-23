import { afterEach, describe, expect, it } from "bun:test";
import { createLocalApi, openLocalDatabase } from "./server";
import { createLocalCopilotRuntime, persistCopilotMessages } from "./copilotkit-runtime";

const databases: ReturnType<typeof openLocalDatabase>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function setup(fetcher: typeof fetch = fetch) {
  const db = openLocalDatabase(":memory:");
  databases.push(db);
  return {
    db,
    handler: createLocalApi(db, {
      modelBaseUrl: "http://127.0.0.1:52072/v1",
      modelName: "test-model",
      apiKey: "test-key",
      requestTimeoutMs: 5000,
    }, fetcher),
  };
}

describe("OpenBot local backend", () => {
  it("serves the standalone local chat page", async () => {
    const { handler } = setup();
    const response = await handler(new Request("http://localhost/"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    expect(await response.text()).toContain("Your local assistant");
  });

  it("exposes the official CopilotKit v2 runtime info route without Intelligence", async () => {
    const db = openLocalDatabase(":memory:");
    databases.push(db);
    const runtime = createLocalCopilotRuntime({
      modelBaseUrl: "http://127.0.0.1:52072/v1",
      modelName: "test-model",
      apiKey: "local-only",
    }, db);
    const response = await runtime(new Request("http://localhost/api/copilotkit/info"));
    expect(response.status).toBe(200);
    const info = await response.json() as { agents?: Record<string, unknown> };
    expect(info.agents).toBeDefined();
    expect(info.agents).toHaveProperty("default");
    expect(info.agents).toHaveProperty("personal-assistant");
  });

  it("delegates CopilotKit subroutes to the configured runtime handler", async () => {
    let receivedPath = "";
    const runtime = async (request: Request) => {
      receivedPath = new URL(request.url).pathname;
      return Response.json({ local: true });
    };
    const db = openLocalDatabase(":memory:");
    databases.push(db);
    const handler = createLocalApi(db, undefined, fetch, runtime);
    const response = await handler(new Request("http://localhost/api/copilotkit/info"));
    expect(response.status).toBe(200);
    expect(receivedPath).toBe("/api/copilotkit/info");
    expect(await response.json()).toEqual({ local: true });
  });

  it("persists CopilotKit run transcripts to SQLite idempotently", () => {
    const db = openLocalDatabase(":memory:");
    databases.push(db);
    const messages = [
      { id: "local-user-1", role: "user", content: "Hello local OpenBot" },
      { id: "local-assistant-1", role: "assistant", content: "Hello. I am running locally." },
    ];
    persistCopilotMessages(db, "local-thread-1", "local-run-1", messages);
    persistCopilotMessages(db, "local-thread-1", "local-run-1", messages);
    expect(db.query("SELECT title FROM threads WHERE id=?").get("local-thread-1"))
      .toEqual({ title: "Hello local OpenBot" });
    expect(db.query("SELECT role,content FROM messages ORDER BY rowid").all()).toEqual([
      { role: "user", content: "Hello local OpenBot" },
      { role: "assistant", content: "Hello. I am running locally." },
    ]);
    expect(db.query("SELECT status FROM runs WHERE id=?").get("local-run-1"))
      .toEqual({ status: "completed" });
  });

  it("serves the existing app's local personal-edition deployment and profile APIs", async () => {
    const { handler } = setup();
    const deployment = await handler(new Request("http://localhost/api/v2/organizations/default/deployment"));
    expect(deployment.status).toBe(200);
    expect(await deployment.json()).toMatchObject({
      edition: "personal",
      localEvaluation: true,
      authProviders: [],
      ssoConfigured: false,
      ssoRequired: false,
      builtInBots: true,
    });

    const person = await handler(new Request("http://localhost/api/v2/organizations/default/people/me"));
    expect(person.status).toBe(200);
    expect(await person.json()).toMatchObject({
      person: {
        id: "local-user",
        role: "owner",
        onboarding: null,
        providers: [],
        revoked: false,
      },
      openbotVersion: null,
    });
  });

  it("lists and creates persistent Bots through the existing v2 API paths", async () => {
    const { handler, db } = setup();
    const initial = await handler(new Request("http://localhost/api/v2/organizations/default/bots"));
    expect(await initial.json()).toMatchObject({
      bots: [{ id: "personal-assistant", name: "Personal Assistant", systemOwned: true, packageBotId: "personal-assistant", builtIn: true }],
      nextCursor: null,
    });

    const created = await handler(new Request("http://localhost/api/v2/organizations/default/bots", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Research Assistant",
        title: "Research",
        roleDescription: "Research supplied documents and summarize evidence.",
        visibility: "private",
      }),
    }));
    expect(created.status).toBe(201);
    const body = await created.json() as { bot: { id: string; name: string; mine: boolean } };
    expect(body.bot).toMatchObject({ name: "Research Assistant", mine: true, canManage: true });
    expect(db.query("SELECT name FROM local_bots WHERE id=?").get(body.bot.id)).toEqual({
      name: "Research Assistant",
    });
  });

  it("registers newly created Bots as local runtime agents", async () => {
    const db = openLocalDatabase(":memory:");
    databases.push(db);
    const runtime = createLocalCopilotRuntime({ modelBaseUrl: "http://127.0.0.1:52072/v1", modelName: "test-model", apiKey: "local-only" }, db);
    const handler = createLocalApi(db, { modelBaseUrl: "http://127.0.0.1:52072/v1", modelName: "test-model", apiKey: "local-only", requestTimeoutMs: 5000 }, fetch, runtime);
    const created = await handler(new Request("http://localhost/api/v2/organizations/default/bots", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Local Researcher", title: "Research", roleDescription: "Research documents", visibility: "private" }),
    }));
    expect(created.status).toBe(201);
    const body = await created.json() as { bot: { id: string } };
    const infoResponse = await runtime(new Request("http://localhost/api/copilotkit/info"));
    const info = await infoResponse.json() as { agents: Record<string, unknown> };
    expect(info.agents).toHaveProperty(body.bot.id);
  });
  it("creates, lists and reads conversations through the existing v2 API", async () => {
    const { handler, db } = setup();
    const created = await handler(new Request("http://localhost/api/v2/organizations/default/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botIds: ["personal-assistant"] }),
    }));
    expect(created.status).toBe(201);
    const body = await created.json() as { conversation: { id: string; botIds: string[]; threadId: string; active: boolean } };
    expect(body.conversation).toMatchObject({ botIds: ["personal-assistant"], active: true });
    expect(db.query("SELECT id FROM threads WHERE id=?").get(body.conversation.threadId)).toBeTruthy();
    persistCopilotMessages(db, body.conversation.threadId, "conversation-run-1", [
      { id: "conversation-user-1", role: "user", content: "Summarize this project" },
      { id: "conversation-assistant-1", role: "assistant", content: "This project is running locally." },
    ]);
    const listed = await handler(new Request("http://localhost/api/v2/organizations/default/conversations?botId=personal-assistant"));
    const page = await listed.json() as { conversations: { id: string; opening: string; lastMessage: string; lastMessageBotId: string }[]; nextCursor: string | null };
    expect(page.nextCursor).toBeNull();
    expect(page.conversations).toMatchObject([{ id: body.conversation.id, opening: "Summarize this project", lastMessage: "This project is running locally.", lastMessageBotId: "personal-assistant" }]);
    const detail = await handler(new Request("http://localhost/api/v2/organizations/default/conversations/" + body.conversation.id));
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ conversation: { id: body.conversation.id, threadId: body.conversation.threadId } });
  });

  it("creates and validates app-managed local conversation threads", async () => {
    const { handler } = setup();
    const created = await handler(new Request("http://localhost/api/v2/organizations/default/conversation-threads", { method: "POST" }));
    expect(created.status).toBe(200);
    const body = await created.json() as { threadId: string };
    const status = await handler(new Request("http://localhost/api/v2/organizations/default/conversation-threads/" + body.threadId));
    expect(await status.json()).toEqual({ known: true });
    const missing = await handler(new Request("http://localhost/api/v2/organizations/default/conversation-threads/not-a-thread"));
    expect(await missing.json()).toEqual({ known: false });
  });

  it("returns the local personal Bot detail by its existing v2 API path", async () => {
    const { handler } = setup();
    const response = await handler(new Request("http://localhost/api/v2/organizations/default/bots/personal-assistant"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ bot: { id: "personal-assistant", instructions: expect.any(String), builtIn: true } });
  });
  it("does not expose local personal-edition data under an unknown organization", async () => {
    const { handler } = setup();
    const response = await handler(new Request("http://localhost/api/v2/organizations/not-default/bots"));
    expect(response.status).toBe(404);
  });

  it("reports health without contacting a cloud service", async () => {
    const { handler } = setup();
    const response = await handler(new Request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok", service: "openbot-local-backend" });
  });

  it("persists threads and explicitly supplied memories", async () => {
    const { handler, db } = setup();
    const created = await handler(new Request("http://localhost/api/local/v1/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Local test" }),
    }));
    expect(created.status).toBe(201);
    const thread = await created.json() as { id: string };
    const saved = await handler(new Request(`http://localhost/api/local/v1/threads/${thread.id}/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "The preferred project model is local-coder." }),
    }));
    expect(saved.status).toBe(201);
    expect(db.query("SELECT COUNT(*) AS count FROM memories").get()).toEqual({ count: 1 });
    const listed = await handler(new Request("http://localhost/api/local/v1/threads"));
    expect(await listed.json()).toHaveLength(1);
  });

  it("serves persisted messages using the OpenBot history and pagination shape", async () => {
    const { handler, db } = setup();
    persistCopilotMessages(db, "history-thread", "history-run", [
      { id: "history-user-1", role: "user", content: "First question" },
      { id: "history-assistant-1", role: "assistant", content: "First answer" },
      { id: "history-user-2", role: "user", content: "Second question" },
      { id: "history-assistant-2", role: "assistant", content: "Second answer" },
    ]);

    const full = await handler(new Request("http://localhost/api/local/v1/threads/history-thread/messages"));
    const fullBody = await full.json() as { messages: { id: string }[] };
    expect(fullBody.messages.map((message) => message.id)).toEqual([
      "history-user-1",
      "history-assistant-1",
      "history-user-2",
      "history-assistant-2",
    ]);

    const after = await handler(new Request(
      "http://localhost/api/local/v1/threads/history-thread/messages?after=history-assistant-1",
    ));
    const afterBody = await after.json() as { messages: { id: string }[]; after: { found: boolean } };
    expect(afterBody.after.found).toBe(true);
    expect(afterBody.messages.map((message) => message.id)).toEqual([
      "history-user-2",
      "history-assistant-2",
    ]);

    const before = await handler(new Request(
      "http://localhost/api/local/v1/threads/history-thread/messages?before=history-user-2&limit=1",
    ));
    const beforeBody = await before.json() as {
      messages: { id: string }[];
      before: { found: boolean };
      page: { hasOlder: boolean; olderThan?: string };
    };
    expect(beforeBody.before.found).toBe(true);
    expect(beforeBody.messages.map((message) => message.id)).toEqual(["history-assistant-1"]);
    expect(beforeBody.page).toMatchObject({ hasOlder: true, olderThan: "history-assistant-1" });
  });

  it("streams a local model answer and injects relevant saved memory", async () => {
    let submittedMessages: { role: string; content: string }[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body));
      submittedMessages = payload.messages;
      return new Response(
        'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"from local model."}}]}\n\n' +
        "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    };
    const { handler, db } = setup(mockFetch);
    const created = await handler(new Request("http://localhost/api/local/v1/threads", { method: "POST" }));
    const thread = await created.json() as { id: string };
    await handler(new Request(`http://localhost/api/local/v1/threads/${thread.id}/memories`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "My preferred model is local-coder." }),
    }));
    const response = await handler(new Request(`http://localhost/api/local/v1/threads/${thread.id}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runId: "run-test-1",
        messages: [{ id: "user-1", role: "user", content: "What model do I prefer?" }],
      }),
    }));
    const stream = await response.text();
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    expect(stream).toContain('"type":"RUN_STARTED"');
    expect(stream).toContain('"type":"TEXT_MESSAGE_CONTENT"');
    expect(stream).toContain("Hello ");
    expect(stream).toContain("from local model.");
    expect(stream).toContain('"type":"RUN_FINISHED"');
    expect(submittedMessages[0].content).toContain("local-coder");
    const stored = db.query("SELECT role,content FROM messages ORDER BY rowid").all();
    expect(stored).toEqual([
      { role: "user", content: "What model do I prefer?" },
      { role: "assistant", content: "Hello from local model." },
    ]);
  });

  it("partially updates a local Bot and refreshes its runtime agent", async () => {
    const db = openLocalDatabase(":memory:");
    databases.push(db);
    const runtime = createLocalCopilotRuntime({ modelBaseUrl: "http://127.0.0.1:52072/v1", modelName: "test-model", apiKey: "local-only" }, db);
    const handler = createLocalApi(db, { modelBaseUrl: "http://127.0.0.1:52072/v1", modelName: "test-model", apiKey: "local-only", requestTimeoutMs: 5000 }, fetch, runtime);
    const created = await handler(new Request("http://localhost/api/v2/organizations/default/bots", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Before", title: "Initial", roleDescription: "Initial role", visibility: "private" }),
    }));
    const { bot } = await created.json() as { bot: { id: string } };
    const updated = await handler(new Request("http://localhost/api/v2/organizations/default/bots/" + bot.id, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "After" }),
    }));
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ bot: { id: bot.id, name: "After", title: "Initial", roleDescription: "Initial role" } });
    const infoResponse = await runtime(new Request("http://localhost/api/copilotkit/info"));
    const info = await infoResponse.json() as { agents: Record<string, unknown> };
    expect(info.agents).toHaveProperty(bot.id);
  });

  it("protects the built-in Bot and deletes user-created Bots from the runtime", async () => {
    const db = openLocalDatabase(":memory:");
    databases.push(db);
    const runtime = createLocalCopilotRuntime({ modelBaseUrl: "http://127.0.0.1:52072/v1", modelName: "test-model", apiKey: "local-only" }, db);
    const handler = createLocalApi(db, { modelBaseUrl: "http://127.0.0.1:52072/v1", modelName: "test-model", apiKey: "local-only", requestTimeoutMs: 5000 }, fetch, runtime);
    const protectedResponse = await handler(new Request("http://localhost/api/v2/organizations/default/bots/personal-assistant", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Changed" }) }));
    expect(protectedResponse.status).toBe(403);
    const created = await handler(new Request("http://localhost/api/v2/organizations/default/bots", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Temporary", roleDescription: "Temporary Bot" }),
    }));
    const { bot } = await created.json() as { bot: { id: string } };
    const deleted = await handler(new Request("http://localhost/api/v2/organizations/default/bots/" + bot.id, { method: "DELETE" }));
    expect(deleted.status).toBe(204);
    const info = await (await runtime(new Request("http://localhost/api/copilotkit/info"))).json() as { agents: Record<string, unknown> };
    expect(info.agents).not.toHaveProperty(bot.id);
    const detail = await handler(new Request("http://localhost/api/v2/organizations/default/bots/" + bot.id));
    expect(detail.status).toBe(404);
  });

  it("renames and pins conversations, records read position, and deletes transcript data", async () => {
    const { handler, db } = setup();
    const created = await handler(new Request("http://localhost/api/v2/organizations/default/conversations", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botIds: ["personal-assistant"] }),
    }));
    const { conversation } = await created.json() as { conversation: { id: string; threadId: string } };
    persistCopilotMessages(db, conversation.threadId, "manage-run", [
      { id: "manage-user", role: "user", content: "Keep this message" },
      { id: "manage-assistant", role: "assistant", content: "Saved answer" },
    ]);
    const update = await handler(new Request("http://localhost/api/v2/organizations/default/conversations/" + conversation.id, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Project notes", pinned: true }),
    }));
    expect(await update.json()).toEqual({ summary: "Project notes", pinned: true });
    const markRead = await handler(new Request("http://localhost/api/v2/organizations/default/conversations/" + conversation.id + "/mark-read", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: "manage-assistant" }),
    }));
    expect(markRead.status).toBe(204);
    const listed = await handler(new Request("http://localhost/api/v2/organizations/default/conversations"));
    expect(await listed.json()).toMatchObject({
      conversations: [{ id: conversation.id, summary: "Project notes", pinned: true, lastReadMessageId: "manage-assistant" }],
    });
    const deleted = await handler(new Request("http://localhost/api/v2/organizations/default/conversations/" + conversation.id, { method: "DELETE" }));
    expect(deleted.status).toBe(204);
    expect(db.query("SELECT id FROM threads WHERE id=?").get(conversation.threadId)).toBeNull();
    const repeated = await handler(new Request("http://localhost/api/v2/organizations/default/conversations/" + conversation.id, { method: "DELETE" }));
    expect(repeated.status).toBe(204);
  });

  it("refuses failed-start discard when a conversation already has messages", async () => {
    const { handler, db } = setup();
    const created = await handler(new Request("http://localhost/api/v2/organizations/default/conversations", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botIds: ["personal-assistant"] }),
    }));
    const { conversation } = await created.json() as { conversation: { id: string; threadId: string } };
    persistCopilotMessages(db, conversation.threadId, "discard-run", [
      { id: "discard-user", role: "user", content: "Already sent" },
    ]);
    const response = await handler(new Request("http://localhost/api/v2/organizations/default/conversations/" + conversation.id + "?discardFailedStart=true", { method: "DELETE" }));
    expect(response.status).toBe(409);
  });

  it("rejects duplicate run identifiers", async () => {
    const { handler } = setup(async () => new Response("data: [DONE]\n\n"));
    const created = await handler(new Request("http://localhost/api/local/v1/threads", { method: "POST" }));
    const thread = await created.json() as { id: string };
    const send = () => handler(new Request(`http://localhost/api/local/v1/threads/${thread.id}/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "same-run", messages: [{ role: "user", content: "Hi" }] }),
    }));
    const first = await send();
    await first.text();
    const second = await send();
    expect(second.status).toBe(409);
  });

  it("runs a group conversation sequentially and persists Bot attribution", async () => {
    let calls = 0;
    const prompts: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      calls += 1;
      const payload = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] };
      prompts.push(payload.messages.map((message) => message.content).join("\n"));
      const answer = calls === 1 ? "First specialist response." : "Second specialist builds on the first.";
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n` + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    };
    const { handler, db } = setup(mockFetch);
    const createdBot = await handler(new Request("http://localhost/api/v2/organizations/default/bots", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Second Specialist", title: "Independent review", roleDescription: "Review the first answer critically.", instructions: "Always challenge unsupported assumptions.", visibility: "private" }),
    }));
    const { bot } = await createdBot.json() as { bot: { id: string } };
    const createdConversation = await handler(new Request("http://localhost/api/v2/organizations/default/conversations", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botIds: ["personal-assistant", bot.id], group: true }),
    }));
    expect(createdConversation.status).toBe(201);
    const { conversation } = await createdConversation.json() as { conversation: { id: string; threadId: string; botIds: string[] } };
    expect(conversation.botIds).toEqual(["personal-assistant", bot.id]);
    const response = await handler(new Request(`http://localhost/api/local/v1/threads/${conversation.threadId}/runs`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "group-run-1", messages: [{ role: "user", content: "Review this design." }] }),
    }));
    const stream = await response.text();
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect(prompts[0]).toContain("Personal Assistant");
    expect(prompts[1]).toContain("Always challenge unsupported assumptions.");
    expect(prompts[1]).toContain("First specialist response.");
    expect(stream).toContain('"botId":"personal-assistant"');
    expect(stream).toContain(`"botId":"${bot.id}"`);
    expect(stream).toContain('"type":"RUN_FINISHED"');
    const persisted = db.query("SELECT role,content,bot_id AS botId FROM messages WHERE thread_id=? ORDER BY rowid").all(conversation.threadId);
    expect(persisted).toEqual([
      { role: "user", content: "Review this design.", botId: null },
      { role: "assistant", content: "First specialist response.", botId: "personal-assistant" },
      { role: "assistant", content: "Second specialist builds on the first.", botId: bot.id },
    ]);
  });

  it("announces, drafts and publishes locally registered UI components", async () => {
    const { handler, db } = setup();
    const base = "http://localhost/api/v2/organizations/default/components";
    const announce = await handler(new Request(base + "/announce", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ components: [{ name: "showSummaryCard", title: "Summary card", kind: "card", description: "Show a concise summary." }] }),
    }));
    expect(announce.status).toBe(200);
    expect(await announce.json()).toEqual({ added: ["showSummaryCard"] });
    const listed = await handler(new Request(base));
    expect(await listed.json()).toMatchObject({ components: [{ name: "showSummaryCard", published: true }] });
    const draft = await handler(new Request(base + "/showSummaryCard/draft", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "A locally edited summary component." }),
    }));
    expect(draft.status).toBe(200);
    expect(await draft.json()).toMatchObject({ component: { published: true, title: "Summary card", hasUnpublishedChanges: true, draft: { description: "A locally edited summary component." } } });
    const publish = await handler(new Request(base + "/showSummaryCard/publish", { method: "POST" }));
    expect(publish.status).toBe(200);
    expect(await publish.json()).toMatchObject({ component: { published: true, title: "Summary card", description: "A locally edited summary component.", hasUnpublishedChanges: false } });
    expect(db.query("SELECT published,draft_json FROM local_components WHERE name=?").get("showSummaryCard")).toEqual({ published: 1, draft_json: null });
  });

  it("rejects malformed component announcements without persisting partial data", async () => {
    const { handler, db } = setup();
    const response = await handler(new Request("http://localhost/api/v2/organizations/default/components/announce", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ components: [{ name: "@unsafe", title: "Unsafe", kind: "card", description: "No" }] }),
    }));
    expect(response.status).toBe(400);
    expect(db.query("SELECT COUNT(*) AS count FROM local_components").get()).toEqual({ count: 0 });
  });

  it("enforces component publication and per-Bot allow/withhold decisions", async () => {
    const { handler } = setup();
    const root = "http://localhost/api/v2/organizations/default";
    await handler(new Request(root + "/components/announce", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ components: [{ name: "showProjectCard", title: "Project card", kind: "card", description: "Show project status." }] }),
    }));
    const listUrl = root + "/bots/personal-assistant/components";
    const listed = await handler(new Request(listUrl));
    expect(await listed.json()).toMatchObject({ components: [{ name: "showProjectCard", description: "Show project status." }] });
    const blocked = await handler(new Request(root + "/bots/personal-assistant/components/showProjectCard", { method: "DELETE" }));
    expect(blocked.status).toBe(204);
    const withheld = await handler(new Request(listUrl));
    expect(await withheld.json()).toMatchObject({ components: [] });
    const checkDenied = await handler(new Request(root + "/bots/personal-assistant/components/showProjectCard/check", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
    }));
    expect(await checkDenied.json()).toMatchObject({ allowed: false });
    const allowed = await handler(new Request(root + "/bots/personal-assistant/components/showProjectCard", { method: "PUT" }));
    expect(allowed.status).toBe(204);
    const checkAllowed = await handler(new Request(root + "/bots/personal-assistant/components/showProjectCard/check", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
    }));
    expect(await checkAllowed.json()).toEqual({ allowed: true, reason: null });
    const unsupportedCall = await handler(new Request(root + "/bots/personal-assistant/components/showProjectCard/call", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ function: "botActivity", arguments: {} }),
    }));
    expect(await unsupportedCall.json()).toMatchObject({ allowed: false, data: null });
  });

  it("creates and publishes a new Playground component under its custom_ name", async () => {
    const { handler, db } = setup();
    const base = "http://localhost/api/v2/organizations/default/components";
    const source = { html: "<section><h2 id='title'></h2></section>", css: "", jsFunctions: "document.getElementById('title').textContent = window.__args.title;", argumentSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] }, sampleArguments: { title: "Demo" } };
    const draft = await handler(new Request(base + "/custom_demo/draft", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Demo card", description: "Show a demo title.", source }),
    }));
    expect(draft.status).toBe(200);
    expect(await draft.json()).toMatchObject({ component: { name: "custom_demo", kind: "playground", published: false, draft: { title: "Demo card" } } });
    const published = await handler(new Request(base + "/custom_demo/publish", { method: "POST" }));
    expect(published.status).toBe(200);
    expect(await published.json()).toMatchObject({ component: { name: "custom_demo", published: true, source: { html: source.html, revision: 2 } } });
    expect(db.query("SELECT kind,published,revision FROM local_components WHERE name=?").get("custom_demo")).toEqual({ kind: "playground", published: 1, revision: 2 });
  });

  it("supports searchable, editable, pinnable and deletable local memories", async () => {
    const { handler, db } = setup();
    const created = await handler(new Request("http://localhost/api/local/v1/memories", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Preferred model", content: "The preferred coding model is local-coder with a 20GB GPU.", scope: "global", tags: ["model", "local"] }),
    }));
    expect(created.status).toBe(201);
    const body = await created.json() as { memory: { id: string } };
    const search = await handler(new Request("http://localhost/api/local/v1/memories/search", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "coding model local-coder" }),
    }));
    expect(await search.json()).toMatchObject({ memories: [{ id: body.memory.id, title: "Preferred model" }] });
    const updated = await handler(new Request("http://localhost/api/local/v1/memories/" + body.memory.id, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "The selected model is Phi-4.", pinned: true, tags: ["updated"] }),
    }));
    expect(updated.status).toBe(200);
    expect(db.query("SELECT content,pinned,tags_json FROM memories WHERE id=?").get(body.memory.id))
      .toEqual({ content: "The selected model is Phi-4.", pinned: 1, tags_json: '["updated"]' });
    const removed = await handler(new Request("http://localhost/api/local/v1/memories/" + body.memory.id, { method: "DELETE" }));
    expect(removed.status).toBe(204);
    expect(db.query("SELECT COUNT(*) AS count FROM memories").get()).toEqual({ count: 0 });
  });

  it("executes permitted calculator tools and records an audit event", async () => {
    const { handler, db } = setup();
    const response = await handler(new Request("http://localhost/api/local/v1/tools/calculator.evaluate/execute", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: "personal-assistant", arguments: { expression: "(12 + 8) * 2 / 4" } }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { expression: "(12 + 8) * 2 / 4", value: 10 } });
    const denied = await handler(new Request("http://localhost/api/local/v1/tools/calculator.evaluate/execute", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: "personal-assistant", arguments: { expression: "process.exit()" } }),
    }));
    expect(denied.status).toBe(400);
    expect(db.query("SELECT outcome FROM local_tool_audit ORDER BY created_at").all()).toEqual([{ outcome: "executed" }, { outcome: "failed" }]);
  });

  it("enforces per-Bot tool permissions and requires approval before memory writes", async () => {
    const { handler, db } = setup();
    const denied = await handler(new Request("http://localhost/api/local/v1/tools/memory.save/execute", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: "personal-assistant", arguments: { content: "Only save after approval." } }),
    }));
    expect(denied.status).toBe(403);
    const grant = await handler(new Request("http://localhost/api/local/v1/bots/personal-assistant/tools/memory.save", { method: "PUT" }));
    expect(await grant.json()).toMatchObject({ allowed: true });
    const requested = await handler(new Request("http://localhost/api/local/v1/tools/memory.save/execute", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: "personal-assistant", arguments: { content: "Save only after explicit approval.", title: "Approval test" } }),
    }));
    expect(requested.status).toBe(202);
    const pending = await requested.json() as { approval: { id: string; status: string } };
    expect(pending.approval.status).toBe("pending");
    expect(db.query("SELECT COUNT(*) AS count FROM memories").get()).toEqual({ count: 0 });
    const decision = await handler(new Request("http://localhost/api/local/v1/approvals/" + pending.approval.id + "/decision", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "approve" }),
    }));
    expect(await decision.json()).toMatchObject({ approval: { status: "executed", result: { saved: true } } });
    expect(db.query("SELECT content,source FROM memories").get()).toEqual({ content: "Save only after explicit approval.", source: "approved-tool" });
    expect(db.query("SELECT status FROM local_tool_approvals WHERE id=?").get(pending.approval.id)).toEqual({ status: "executed" });
    const audit = await handler(new Request("http://localhost/api/local/v1/tool-audit"));
    expect(await audit.json()).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ outcome: "approval_requested" }), expect.objectContaining({ outcome: "executed" })]) });
  });

  it("rejects approval requests without running their action", async () => {
    const { handler, db } = setup();
    await handler(new Request("http://localhost/api/local/v1/bots/personal-assistant/tools/memory.save", { method: "PUT" }));
    const requested = await handler(new Request("http://localhost/api/local/v1/tools/memory.save/execute", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: "personal-assistant", arguments: { content: "This must not be stored." } }),
    }));
    const pending = await requested.json() as { approval: { id: string } };
    const rejected = await handler(new Request("http://localhost/api/local/v1/approvals/" + pending.approval.id + "/decision", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "reject", reason: "User declined." }),
    }));
    expect(await rejected.json()).toMatchObject({ approval: { status: "rejected" } });
    expect(db.query("SELECT COUNT(*) AS count FROM memories").get()).toEqual({ count: 0 });
  });

  it("exposes permitted local built-in tools through the MCP HTTP protocol", async () => {
    const { handler, db } = setup();
    const endpoint = "http://localhost/api/local/v1/mcp";
    const initialize = await handler(new Request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    }));
    expect(await initialize.json()).toMatchObject({ result: { protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "openbot-local-tools" } } });
    const listed = await handler(new Request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", "x-openbot-bot-id": "personal-assistant" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }));
    expect(await listed.json()).toMatchObject({ result: { tools: expect.arrayContaining([expect.objectContaining({ name: "calculator.evaluate", _meta: { openbotAllowed: true, approvalRequired: false } })]) } });
    const called = await handler(new Request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", "x-openbot-bot-id": "personal-assistant" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "calculator.evaluate", arguments: { expression: "6 * 7" } } }),
    }));
    expect(await called.json()).toMatchObject({ result: { content: [{ type: "text", text: JSON.stringify({ result: { expression: "6 * 7", value: 42 } }) }] } });
    expect(db.query("SELECT outcome FROM local_tool_audit").get()).toEqual({ outcome: "executed" });
  });

  it("persists run events and replays them to a reconnecting SSE client", async () => {
    const fetcher: typeof fetch = async () => new Response(
      'data: {"choices":[{"delta":{"content":"Durable answer"}}]}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    );
    const { handler, db } = setup(fetcher);
    const thread = await handler(new Request("http://localhost/api/local/v1/threads", { method: "POST" }));
    const { id: threadId } = await thread.json() as { id: string };
    const started = await handler(new Request("http://localhost/api/local/v1/threads/" + threadId + "/runs", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "durable-run-1", messages: [{ role: "user", content: "Please answer." }] }),
    }));
    expect(started.status).toBe(200);
    const liveText = await started.text();
    expect(liveText).toContain("RUN_STARTED");
    expect(liveText).toContain("Durable answer");
    expect(liveText).toContain("RUN_FINISHED");
    const history = await handler(new Request("http://localhost/api/local/v1/threads/" + threadId + "/runs"));
    expect(await history.json()).toMatchObject({ runs: [expect.objectContaining({ id: "durable-run-1", status: "completed" })] });
    const status = await handler(new Request("http://localhost/api/local/v1/runs/durable-run-1"));
    expect(await status.json()).toMatchObject({ run: { status: "completed", lastEventId: expect.any(Number) } });
    const replay = await handler(new Request("http://localhost/api/local/v1/runs/durable-run-1/events", { headers: { "Last-Event-ID": "1" } }));
    const replayText = await replay.text();
    expect(replay.headers.get("Content-Type")).toContain("text/event-stream");
    expect(replayText).toContain("Durable answer");
    expect(replayText).toContain("RUN_FINISHED");
    expect(replayText).not.toContain("RUN_STARTED");
    expect(db.query("SELECT COUNT(*) AS count FROM run_events WHERE run_id=?").get("durable-run-1")).toMatchObject({ count: 5 });
  });

  it("cancels an active run and records a durable cancelled status", async () => {
    let observedAbort = false;
    const fetcher: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => { observedAbort = true; reject(new DOMException("Aborted", "AbortError")); }, { once: true });
    });
    const { handler, db } = setup(fetcher);
    const thread = await handler(new Request("http://localhost/api/local/v1/threads", { method: "POST" }));
    const { id: threadId } = await thread.json() as { id: string };
    const response = await handler(new Request("http://localhost/api/local/v1/threads/" + threadId + "/runs", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "cancel-run-1", messages: [{ role: "user", content: "Start then cancel." }] }),
    }));
    const cancel = await handler(new Request("http://localhost/api/local/v1/runs/cancel-run-1/cancel", { method: "POST" }));
    expect(cancel.status).toBe(202);
    await response.text();
    expect(observedAbort).toBe(true);
    expect(db.query("SELECT status FROM runs WHERE id=?").get("cancel-run-1")).toEqual({ status: "cancelled" });
    const duplicate = await handler(new Request("http://localhost/api/local/v1/runs/cancel-run-1/cancel", { method: "POST" }));
    expect(duplicate.status).toBe(409);
  });

  it("supports local skills CRUD with partial tool updates", async () => {
    const { handler, db } = setup();
    const base = "http://localhost/api/v2/organizations/default/skills";
    const saved = await handler(new Request(base + "/standup", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Standup", summary: "Daily update", instructions: "Summarize my work.", tools: ["calendar/list", "github/pulls"] }),
    }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ slug: "standup", ownerId: "local-user", tools: ["calendar/list", "github/pulls"] });
    const patched = await handler(new Request(base + "/standup", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Daily standup", addTools: ["github/issues"], removeTools: ["calendar/list"] }),
    }));
    expect(await patched.json()).toMatchObject({ title: "Daily standup", tools: ["github/pulls", "github/issues"] });
    const listed = await handler(new Request(base));
    expect(await listed.json()).toMatchObject({ skills: [expect.objectContaining({ slug: "standup" })], nextCursor: null });
    expect(db.query("SELECT instructions FROM local_skills WHERE slug='standup'").get()).toEqual({ instructions: "Summarize my work." });
    expect((await handler(new Request(base + "/standup", { method: "DELETE" }))).status).toBe(204);
  });

  it("creates versioned artifacts and rejects stale content writes", async () => {
    const { handler, db } = setup();
    const base = "http://localhost/api/v2/organizations/default/artifacts";
    const created = await handler(new Request(base, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Local plan", kind: "document", content: { markdown: "# Plan" }, note: "First draft" }),
    }));
    expect(created.status).toBe(201);
    expect(created.headers.get("ETag")).toBe('"1"');
    const body = await created.json() as { artifact: { id: string; currentVersion: number }; version: { number: number; bytes: number } };
    expect(body).toMatchObject({ artifact: { title: "Local plan", kind: "document", currentVersion: 1, canEdit: true }, version: { number: 1, current: true } });
    const contentUrl = base + "/" + body.artifact.id + "/content";
    const stale = await handler(new Request(contentUrl, {
      method: "PUT", headers: { "Content-Type": "application/json", "If-Match": '"0"' },
      body: JSON.stringify({ content: { markdown: "# Stale" } }),
    }));
    expect(stale.status).toBe(428);
    const saved = await handler(new Request(contentUrl, {
      method: "PUT", headers: { "Content-Type": "application/json", "If-Match": '"1"' },
      body: JSON.stringify({ content: { markdown: "# Updated" }, note: "Revised" }),
    }));
    expect(saved.status).toBe(200);
    expect(saved.headers.get("ETag")).toBe('"2"');
    const conflict = await handler(new Request(contentUrl, {
      method: "PUT", headers: { "Content-Type": "application/json", "If-Match": '"1"' },
      body: JSON.stringify({ content: { markdown: "# Conflict" } }),
    }));
    expect(conflict.status).toBe(412);
    const versions = await handler(new Request(base + "/" + body.artifact.id + "/versions"));
    expect(await versions.json()).toMatchObject({ versions: [{ number: 2, current: true }, { number: 1, current: false }] });
    const read = await handler(new Request(contentUrl));
    expect(await read.json()).toMatchObject({ content: { markdown: "# Updated" }, version: { number: 2 } });
    expect(db.query("SELECT COUNT(*) AS count FROM local_artifact_versions WHERE artifact_id=?").get(body.artifact.id)).toEqual({ count: 2 });
  });

  it("stores conversation attachments as private local blobs and lists them", async () => {
    const { handler, db } = setup();
    const conversationResponse = await handler(new Request("http://localhost/api/v2/organizations/default/conversations", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botIds: ["personal-assistant"] }),
    }));
    const { conversation } = await conversationResponse.json() as { conversation: { id: string } };
    const form = new FormData();
    form.set("file", new File(["hello local attachment"], "notes.txt", { type: "text/plain" }));
    form.set("uploadGroup", "composer-1");
    const uploaded = await handler(new Request("http://localhost/api/v2/organizations/default/conversations/" + conversation.id + "/attachments", { method: "POST", body: form }));
    expect(uploaded.status).toBe(201);
    const { attachment } = await uploaded.json() as { attachment: { id: string; name: string; sizeBytes: number } };
    expect(attachment).toMatchObject({ name: "notes.txt", sizeBytes: 22 });
    const downloaded = await handler(new Request("http://localhost/api/v2/organizations/default/attachments/" + attachment.id));
    expect(await downloaded.text()).toBe("hello local attachment");
    const files = await handler(new Request("http://localhost/api/v2/organizations/default/conversations/" + conversation.id + "/files"));
    expect(await files.json()).toMatchObject({ files: [expect.objectContaining({ id: attachment.id, name: "notes.txt" })], artifacts: [], links: [] });
    expect(db.query("SELECT size_bytes AS sizeBytes FROM local_attachments WHERE id=?").get(attachment.id)).toEqual({ sizeBytes: 22 });
  });

  it("continues a durable model run after the original SSE viewer disconnects", async () => {
    const fetcher: typeof fetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return new Response('data: {"choices":[{"delta":{"content":"Still running"}}]}\\n\\ndata: [DONE]\\n\\n', { headers: { "Content-Type": "text/event-stream" } });
    };
    const { handler, db } = setup(fetcher);
    const thread = await handler(new Request("http://localhost/api/local/v1/threads", { method: "POST" }));
    const { id: threadId } = await thread.json() as { id: string };
    const response = await handler(new Request("http://localhost/api/local/v1/threads/" + threadId + "/runs", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "disconnect-run-1", messages: [{ role: "user", content: "Keep running." }] }),
    }));
    await response.body?.cancel();
    for (let attempt=0; attempt<30; attempt++) {
      const status = db.query("SELECT status FROM runs WHERE id=?").get("disconnect-run-1") as {status:string};
      if (status?.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(db.query("SELECT status FROM runs WHERE id=?").get("disconnect-run-1")).toEqual({status:"completed"});
    expect(db.query("SELECT COUNT(*) AS count FROM run_events WHERE run_id=? AND event_type='RUN_FINISHED'").get("disconnect-run-1")).toEqual({count:1});
  });

});
