# OpenBot local backend (first vertical slice)

This is the first source-available backend component for the fully local edition. It runs as a separate process and does **not** call CopilotKit Intelligence, CopilotKit entitlement endpoints, or hosted model APIs.

## Current scope

- Local SQLite database for threads, messages, runs and explicitly saved memories.
- OpenAI-compatible streaming chat completions against a local model endpoint.
- AG-UI-style run and text-message events over Server-Sent Events (SSE).
- Relevant saved memories are added to the model's system context.
- Binds to loopback by default; no remote listener or cloud dependency.

A small standalone local chat page is served at `http://127.0.0.1:3210/`. This proves the local persistence, memory and streaming path end to end without the existing application server. It is not yet the full OpenBot UI or a replacement for the complete OpenBot API server. Bot management, computer, MCP, approvals, artifacts, multi-user/team features and integration with the existing app remain subsequent migration tasks.

## Requirements

- Bun 1.4+ (the repository uses Bun 1.4.5).
- A locally running OpenAI-compatible Chat Completions endpoint.
- A model that supports streaming Chat Completions.

## Configure

Copy `.env.local.example` to `.env.local` and edit the model settings. Defaults target Foundry Local:

```dotenv
LOCAL_BACKEND_HOST=127.0.0.1
LOCAL_BACKEND_PORT=3210
LOCAL_DB_PATH=./.local-data/openbot-local.sqlite
LOCAL_LLM_BASE_URL=http://127.0.0.1:52072/v1
LOCAL_LLM_MODEL=phi-4
LOCAL_LLM_API_KEY=local-only
LOCAL_LLM_TIMEOUT_MS=120000
```

Use the exact model ID returned by `GET http://127.0.0.1:52072/v1/models`; Foundry Local's installed model ID may differ from the friendly model name. For Ollama, use `http://127.0.0.1:11434/v1` and the exact model name shown by `ollama list`. If using your LAN LiteLLM gateway, set `LOCAL_LLM_BASE_URL` to its `/v1` URL and `LOCAL_LLM_MODEL` to the configured alias. The API key can be a placeholder if the local server does not validate it.

## Start on Windows

From PowerShell at the repository root:

```powershell
Copy-Item .env.local.example .env.local
# Edit .env.local, then:
.\scripts\start-local-backend.ps1
```

The process stays in the foreground. Press Ctrl+C to stop it. Data is stored in `.local-data/openbot-local.sqlite` unless `LOCAL_DB_PATH` is changed. Back up that file while the service is stopped.

## API smoke test

```powershell
Invoke-RestMethod http://127.0.0.1:3210/health

$thread = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3210/api/local/v1/threads -ContentType 'application/json' -Body '{"title":"Local test"}'

Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3210/api/local/v1/threads/$($thread.id)/memories" -ContentType 'application/json' -Body '{"content":"My preferred model is local-coder."}'
```

A run uses SSE. Example request (use a client that can read a streaming response):

```json
{
  "runId": "unique-run-id",
  "messages": [
    { "role": "user", "content": "What model do I prefer?" }
  ]
}
```

POST it to `/api/local/v1/threads/{threadId}/runs`. The server emits `RUN_STARTED`, `TEXT_MESSAGE_START`, one or more `TEXT_MESSAGE_CONTENT` events, then `TEXT_MESSAGE_END` and `RUN_FINISHED`. Model failures emit `RUN_ERROR`.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Local backend health |
| POST | `/api/local/v1/threads` | Create a conversation |
| GET | `/api/local/v1/threads` | List conversations |
| GET | `/api/local/v1/threads/{id}/messages` | Read persisted messages |
| POST | `/api/local/v1/threads/{id}/memories` | Explicitly save a memory |
| POST | `/api/local/v1/threads/{id}/runs` | Run local model and stream events |

## Tests

Run the focused tests with:

```powershell
bun run local:backend:test
```

The tests cover the local page, health, thread and memory persistence, memory context injection, SSE streaming and duplicate run protection.

## Security and current limitations

- Single-user local mode only. There is no login or multi-user boundary yet.
- Bind only to loopback. Do not set `LOCAL_BACKEND_HOST=0.0.0.0` on an untrusted network.
- The current memory API stores only facts explicitly submitted to it; automatic memory extraction, review/forget UI, vector embeddings and per-user isolation are not implemented yet.
- Tool calling and computer/MCP execution are not implemented in this first slice. The assistant is instructed not to claim it executed tools.
- The frontend has not yet been switched to these endpoints.
- No PowerShell/Bun/model integration test was possible in the editing environment. Run the tests on the target Windows machine before relying on this service.
