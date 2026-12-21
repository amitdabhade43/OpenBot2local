import { afterEach, describe, expect, it } from "bun:test";
import { createLocalApi, openLocalDatabase } from "./server";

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
    const saved = await handler(new Request(\`http://localhost/api/local/v1/threads/\${thread.id}/memories\`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "The preferred project model is local-coder." }),
    }));
    expect(saved.status).toBe(201);
    expect(db.query("SELECT COUNT(*) AS count FROM memories").get()).toEqual({ count: 1 });
    const listed = await handler(new Request("http://localhost/api/local/v1/threads"));
    expect(await listed.json()).toHaveLength(1);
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
    await handler(new Request(\`http://localhost/api/local/v1/threads/\${thread.id}/memories\`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "My preferred model is local-coder." }),
    }));
    const response = await handler(new Request(\`http://localhost/api/local/v1/threads/\${thread.id}/runs\`, {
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
    const stored = db.query("SELECT role,content FROM messages ORDER BY created_at,id").all();
    expect(stored).toEqual([
      { role: "user", content: "What model do I prefer?" },
      { role: "assistant", content: "Hello from local model." },
    ]);
  });

  it("rejects duplicate run identifiers", async () => {
    const { handler } = setup(async () => new Response("data: [DONE]\n\n"));
    const created = await handler(new Request("http://localhost/api/local/v1/threads", { method: "POST" }));
    const thread = await created.json() as { id: string };
    const send = () => handler(new Request(\`http://localhost/api/local/v1/threads/\${thread.id}/runs\`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "same-run", messages: [{ role: "user", content: "Hi" }] }),
    }));
    const first = await send();
    await first.text();
    const second = await send();
    expect(second.status).toBe(409);
  });
});
