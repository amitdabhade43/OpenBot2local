# OpenBot local backend (local chat and CopilotKit runtime)

This is the first source-available backend component for the fully local edition. It runs as a separate process and does **not** call CopilotKit Intelligence, CopilotKit entitlement endpoints, or hosted model APIs.

## Current scope

- Local SQLite database for threads, messages, runs, explicitly saved memories and user-created Bots.
- Compatibility endpoints for the existing app's personal-edition bootstrap, local owner profile, Bot list/detail/create, conversation create/list/read, and conversation-thread create/check under the existing `/api/v2/organizations/default/...` routes.
- SQLite-backed conversation rows are linked to local runtime thread IDs; runtime transcript persistence updates the conversation preview and last-message metadata.
- OpenAI-compatible streaming chat completions against a local model endpoint.
- The official CopilotKit v2 multi-route runtime at `/api/copilotkit`, using the installed `@copilotkit/runtime` SDK and AG-UI protocol.
- Existing app conversation thread creation, validation and transcript reads can use the local SQLite API when local runtime mode is enabled.
- CopilotKit run transcripts are persisted in SQLite and can be read back through the local history API.
- A separate compatibility chat API that streams OpenAI-compatible completions over SSE.
- Relevant saved memories are added to the model's system context.
- Binds to loopback by default; no remote listener or cloud dependency.

A small standalone local chat page is served at `http://127.0.0.1:3210/`. The existing app can also use the local CopilotKit runtime and the initial personal-edition REST compatibility layer. This replaces only the API paths listed below. Bot updates/deletion, skills, approvals, attachments, computer/browser services, MCP grants, artifacts, realtime services and other API domains still need migration before the complete application can run locally.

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

## Connect the existing app's CopilotKit provider

The existing app can target the local CopilotKit runtime without changing its default hosted/deployment route:

1. Copy `app/.env.local.example` to `app/.env.local`. It sets `SERVER_PORT=3210` for the Vite `/api` proxy and `VITE_OPENBOT_LOCAL_BACKEND_URL=http://127.0.0.1:3210/api/copilotkit` for the runtime.
2. Start the local backend as described below.
3. Start the app from the repository root with `bun run dev` and open `http://localhost:3010`.

The local backend allows credentialed browser requests from the default Vite origin on port 3010. If you change `APP_PORT`, update the explicit origin allow-list in `local-backend/server.ts` before using a different origin. The Vite proxy reads `SERVER_PORT` from `app/.env.local` and targets IPv4 loopback, matching the backend's default `LOCAL_BACKEND_HOST=127.0.0.1`. The local runtime is multi-route: it exposes `/api/copilotkit/info` and the agent run/connect/stop routes expected by the installed v2 provider. It uses `LOCAL_LLM_BASE_URL` and `LOCAL_LLM_MODEL`, and explicitly selects Chat Completions for local OpenAI-compatible servers.

This switches the CopilotKit runtime and the Bot conversation thread/history calls to local SQLite. The local personal-edition profile and deployment bootstrap now allow the existing app's auth guard to treat this as a single-user install without a hosted identity provider. The home screen's Bot discovery and conversation roster, plus creating a one-Bot conversation, now use local REST APIs. This is still a partial API implementation: Bot update/delete, skills, approvals, attachments, browser/computer services, websocket events, artifacts, memory UI and many other API domains remain unavailable. Multi-Bot group conversations are explicitly refused, not silently treated as single-Bot runs. Do not remove the existing API server or hosted deployment path based on this runtime integration alone.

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
| GET | `/api/v2/organizations/default/deployment` | Personal-edition feature and sign-in capabilities |
| GET | `/api/v2/organizations/default/people/me` | Local owner profile |
| GET | `/api/v2/organizations/default/bots` | List local Bots |
| GET | `/api/v2/organizations/default/bots/{id}` | Read a local Bot |
| POST | `/api/v2/organizations/default/bots` | Create a local Bot |
| GET/POST | `/api/v2/organizations/default/conversations` | List or create one-Bot conversations |
| GET | `/api/v2/organizations/default/conversations/{id}` | Read a local conversation |
| POST | `/api/v2/organizations/default/conversation-threads` | Create a direct-chat thread |
| GET | `/api/v2/organizations/default/conversation-threads/{id}` | Check a local thread |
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

The tests cover the local page, health, thread and memory persistence, memory context injection, SSE streaming, duplicate run protection, CopilotKit v2 `/info` discovery, dynamic local Bot registration, route delegation, personal-edition profile/Bot APIs, conversation create/list/read, thread create/check, runtime transcript persistence and full/incremental/older-page transcript reads. The runtime discovery test does not call the model; a real agent run still requires the configured model endpoint.

## Security and current limitations

- Single-user local mode only. The personal-edition profile is a local owner identity, not a sign-in system; there is no multi-user boundary yet.
- The v2 compatibility surface is intentionally partial: profile/deployment bootstrap, Bot list/detail/create, single-Bot conversation create/list/read, and thread create/check are implemented. Bot update/delete, skills, approvals, attachments, browser/computer services, websocket events, artifacts and the remaining app API domains are not yet implemented.
- A Bot can be created and registered with the runtime dynamically. User-created Bot configuration currently covers its name, title, role description and visibility; the personal starter Bot has its own fixed local instructions. The local runtime currently provides model chat, not the full server-side tool execution stack.
- Bind only to loopback. Do not set `LOCAL_BACKEND_HOST=0.0.0.0` on an untrusted network.
- The current memory API stores only facts explicitly submitted to it; automatic memory extraction, review/forget UI, vector embeddings and per-user isolation are not implemented yet.
- Tool calling and computer/MCP execution are not implemented in this first slice. The assistant is instructed not to claim it executed tools.
- The existing CopilotKit provider now has an opt-in runtime URL override, but the other OpenBot API domains and authenticated app startup are not replaced.
- GitHub Actions runs the Bun backend tests, a dedicated local-backend TypeScript check, and the app typecheck. A passing CI run does not replace a Windows smoke test with your actual Foundry Local model endpoint.


## Bot and conversation management

The local REST compatibility layer supports creating, listing, reading, partially updating, and deleting user-created local Bots. Updating a Bot's name, title, role description, or visibility refreshes its local runtime agent. The built-in Personal Assistant is protected from modification and deletion. Deleting a custom Bot removes it from Bot discovery and runtime registration; existing conversation transcripts remain stored and are marked inactive.

Single-Bot conversations support create, list, read, rename, pin/unpin, mark-read position, and delete. Deleting a conversation also deletes its local thread and transcript. The `discardFailedStart=true` option is stricter: it only removes an empty conversation. Changing a conversation's Bot and multi-Bot group conversations are not yet supported.

These are local-mode capabilities, not a claim of full OpenBot API parity. Generative UI remains disabled until the local implementation supports validated structured UI output and the full interaction lifecycle.
