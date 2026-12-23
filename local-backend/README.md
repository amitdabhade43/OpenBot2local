# OpenBot local backend (local chat and CopilotKit runtime)

This is the first source-available backend component for the fully local edition. It runs as a separate process and does **not** call CopilotKit Intelligence, CopilotKit entitlement endpoints, or hosted model APIs.

## Current scope

- Local SQLite database for threads, messages, runs, explicitly saved memories and user-created Bots.
- Compatibility endpoints for the existing app's personal-edition bootstrap, local owner profile, Bot management, conversation create/list/read, and conversation-thread create/check under the existing `/api/v2/organizations/default/...` routes.
- Ordered multi-Bot conversations (1–8 distinct Bots) on the local thread-run API. Each Bot runs sequentially against the shared transcript with its own identity, role description and instructions; assistant messages retain Bot attribution in SQLite and SSE events.
- Local generative-UI component catalogue compatible with the app's GalleryTools: component announcement, list/detail, draft editing, publish/unpublish, Playground deletion, per-Bot component allow/withhold, and call-time component checks.
- CopilotKit local agent step limit raised to 10 so frontend tools can complete their model/tool/model interaction cycle.
- SQLite-backed conversation rows are linked to local runtime thread IDs; runtime transcript persistence updates the conversation preview and last-message metadata.
- OpenAI-compatible streaming chat completions against a local model endpoint.
- Durable local run state and an append-only SQLite event log. A disconnected SSE viewer does not cancel model execution; it can reconnect with `Last-Event-ID` or `?after=` and replay missed events.
- Run status/history APIs, explicit cancellation, partial transcript preservation and startup recovery that marks runs interrupted if the backend restarted.
- The official CopilotKit v2 multi-route runtime at `/api/copilotkit`, using the installed `@copilotkit/runtime` SDK and AG-UI protocol.
- Existing app conversation thread creation, validation and transcript reads can use the local SQLite API when local runtime mode is enabled.
- CopilotKit run transcripts are persisted in SQLite and can be read back through the local history API.
- A separate compatibility chat API that streams OpenAI-compatible completions over SSE.
- Relevant saved memories are retrieved with SQLite FTS5 ranking (with a LIKE fallback) and added to the model's system context. Scoped memory metadata supports global, thread, Bot and conversation ownership.
- Binds to loopback by default; no remote listener or cloud dependency.

A small standalone local chat page is served at `http://127.0.0.1:3210/`. The existing app can also use the local CopilotKit runtime and local component registry. This replaces only the API paths listed below. Durable run events are available over local SSE, but the upstream Phoenix WebSocket protocol, join-token flow, conversation presence/typing, and full group-conversation lifecycle are not yet implemented; the app-facing `sharedConversations` capability therefore remains disabled. Core local skill CRUD, versioned typed artifacts, and conversation attachment storage/download are implemented, but skill imports/team grants, artifact page runtime/sharing/comments/exports/assets, multipart resumable attachment uploads, computer/browser services and many other API domains remain outside this batch. The local backend exposes its built-in tools through a stateless MCP-compatible HTTP endpoint at `/api/local/v1/mcp` (initialize, tools/list, tools/call and ping). It is an MCP server for these local tools, not yet an MCP client for launching/connecting arbitrary external MCP servers or a general command execution host.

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

This switches the CopilotKit runtime and the Bot conversation thread/history calls to local SQLite. The local personal-edition profile and deployment bootstrap allow the existing app's auth guard to treat this as a single-user install without a hosted identity provider. The app's compiled GalleryTools can announce components, receive per-Bot grants, check a component immediately before drawing it, and render through the existing sandboxed component renderer. The local thread-run API also supports sequential multi-Bot execution, but that is not yet wired into the app's complete group-conversation/realtime lifecycle. Do not remove the existing API server or hosted deployment path based on this runtime integration alone.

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
| GET/POST | `/api/v2/organizations/default/conversations` | List or create conversations with 1–8 ordered Bots |
| GET | `/api/v2/organizations/default/conversations/{id}` | Read a local conversation |
| POST | `/api/v2/organizations/default/conversation-threads` | Create a direct-chat thread |
| GET | `/api/v2/organizations/default/conversation-threads/{id}` | Check a local thread |
| POST | `/api/local/v1/threads` | Create a conversation |
| GET | `/api/local/v1/threads` | List conversations |
| GET | `/api/local/v1/threads/{id}/messages` | Read persisted messages |
| POST | `/api/local/v1/threads/{id}/memories` | Explicitly save a thread-linked memory (legacy route) |
| GET/POST | `/api/local/v1/memories` | List/search or create scoped memories |
| POST | `/api/local/v1/memories/search` | Full-text search scoped memories |
| GET/PATCH/DELETE | `/api/local/v1/memories/{id}` | Review, edit, pin/archive or delete a memory |
| GET | `/api/local/v1/tools` | Discover built-in local tools |
| POST | `/api/local/v1/mcp` | MCP Streamable-HTTP-compatible JSON-RPC endpoint for local tools; send `x-openbot-bot-id` to select the Bot context |
| GET | `/api/local/v1/bots/{botId}/tools` | Read a Bot's tool permissions |
| PUT/DELETE | `/api/local/v1/bots/{botId}/tools/{toolName}` | Allow or deny a tool for a Bot |
| POST | `/api/local/v1/tools/{toolName}/execute` | Execute an allowed built-in tool or request approval |
| GET | `/api/local/v1/approvals` | List pending or completed tool approvals |
| POST | `/api/local/v1/approvals/{id}/decision` | Approve or reject a pending tool action |
| GET | `/api/local/v1/tool-audit` | Read the local tool execution audit trail |
| GET | `/api/local/v1/threads/{id}/runs` | List durable run history |
| POST | `/api/local/v1/threads/{id}/runs` | Run one or more local Bots sequentially and stream attributed events |
| GET | `/api/local/v1/runs/{runId}` | Read run status and latest event ID |
| GET | `/api/local/v1/runs/{runId}/events` | Replay and follow run events over SSE; resume with `Last-Event-ID` or `?after=` |
| POST | `/api/local/v1/runs/{runId}/cancel` | Cancel an active local run |
| GET/POST | `/api/v2/organizations/default/components` | List components or announce the app gallery |
| GET | `/api/v2/organizations/default/components/{name}` | Read component publication and draft state |
| PUT/PATCH | `/api/v2/organizations/default/components/{name}/draft` | Save a component draft |
| POST | `/api/v2/organizations/default/components/{name}/publish` | Publish a component draft |
| POST | `/api/v2/organizations/default/components/{name}/unpublish` | Unpublish a component |
| GET | `/api/v2/organizations/default/bots/{botId}/components` | List components available to a Bot |
| PUT/DELETE | `/api/v2/organizations/default/bots/{botId}/components/{name}` | Allow or withhold a component for a Bot |
| POST | `/api/v2/organizations/default/bots/{botId}/components/{name}/check` | Check component permission at call time |
| POST | `/api/v2/organizations/default/bots/{botId}/components/{name}/call` | Fail-closed component data-function call (no local data functions yet) |

## Tests

Run the focused tests with:

```powershell
bun run local:backend:test
```

The tests cover the local page, health, thread and memory persistence, full-text memory search/edit/delete, memory context injection, calculator execution, per-Bot tool permissions, approval-gated memory writes, rejection without side effects, audit logging, durable run event replay/cancellation/status, CopilotKit v2 `/info` discovery, dynamic local Bot registration, route delegation, personal-edition profile/Bot APIs, conversation create/list/read, sequential multi-Bot runs and message attribution, component announcement/drafts/publication, Playground creation, per-Bot component grants and call-time checks, skill CRUD, versioned artifact creation/content conflict handling, attachment upload/download, thread create/check, runtime transcript persistence and full/incremental/older-page transcript reads. Model calls in these tests use a mocked endpoint; a real run still requires the configured local model endpoint.

## Security and current limitations

- Single-user local mode only. The personal-edition profile is a local owner identity, not a sign-in system; there is no multi-user boundary yet.
- The v2 compatibility surface is intentionally partial. Profile/deployment bootstrap, Bot CRUD, conversation create/list/read, local thread APIs, component registry, basic skills CRUD, typed artifact versioning and single-request conversation attachment upload/download are implemented. The upstream Phoenix WebSocket protocol, join-token authentication, conversation presence/typing, group conversation member lifecycle, skills imports/team grants, resumable attachment upload, artifact page runtime/assets/sharing/comments/exports, browser/computer services and remaining API domains are not implemented.
- A Bot can be created and registered with the runtime dynamically. User-created Bot configuration currently covers its name, title, role description, visibility and instructions. The built-in tool API enforces permissions per Bot, but the CopilotKit model agent does not yet invoke these tools autonomously.
- Bind only to loopback. Do not set `LOCAL_BACKEND_HOST=0.0.0.0` on an untrusted network.
- Memory is explicit-save only: there is no automatic memory extraction or vector embedding model. FTS5 is lexical search, not semantic retrieval. Review/edit/archive/delete APIs exist, but the full frontend memory-management UI and multi-user isolation are not implemented.
- The local built-in tool API currently implements `calculator.evaluate`, `memory.search`, and approval-gated `memory.save`. Each Bot has independent allow/deny settings, and executions/decisions are recorded in SQLite. Tool calls are exposed through the local REST API; model-driven tool selection, external MCP server process management/client connections, computer/browser execution and component data functions are not implemented. Component data-function calls fail closed rather than fabricating data.
- The existing CopilotKit provider now has an opt-in runtime URL override. Local single-user app bootstrap remains partial; these APIs do not imply that every OpenBot route or authenticated workflow is replaced.
- GitHub Actions runs the Bun backend tests, a dedicated local-backend TypeScript check, and the app typecheck. A passing CI run does not replace a Windows smoke test with your actual Foundry Local model endpoint.


## Bot and conversation management

The local REST compatibility layer supports creating, listing, reading, partially updating, and deleting user-created local Bots. Updating a Bot's name, title, role description, or visibility refreshes its local runtime agent. The built-in Personal Assistant is protected from modification and deletion. Deleting a custom Bot removes it from Bot discovery and runtime registration; existing conversation transcripts remain stored and are marked inactive.

Conversations support create, list and read with 1–8 ordered Bot IDs, plus rename, pin/unpin, mark-read position and delete. The local thread-run API executes those Bots sequentially, passing each Bot the preceding transcript and recording the responding Bot ID on each assistant message. Deleting a conversation also deletes its local thread and transcript. The `discardFailedStart=true` option is stricter: it only removes an empty conversation. The app-facing group-conversation and realtime lifecycle is still gated off pending the upstream WebSocket, join-token and full shared-conversation API integration. The standalone local thread-run API has durable SSE replay and cancellation, but it is not wire-compatible with the upstream Phoenix Channels threadStream.

These are local-mode capabilities, not a claim of full OpenBot API parity. Generative UI is enabled for the app's existing compiled gallery tools and sandboxed renderer. Custom Playground source is stored and published, but app-side custom Playground rendering and local component data functions still need end-to-end verification.

## Phase 7: local runtime verification

Start the model server first, then run `scripts/start-local-backend.ps1` in one PowerShell window. The launcher queries `/models` and, when the endpoint returns OpenAI-compatible `data[].id` values, verifies that `LOCAL_LLM_MODEL` exactly matches an installed model. It also defaults the backend listener to `127.0.0.1:3210`.

In a second terminal, run the real integration smoke test:

```powershell
bun run local:backend:smoke
```

The smoke test checks, in order:

1. The model server's `/models` endpoint and exact model ID selected by the backend.
2. Backend health and CopilotKit v2 `/info` agent discovery.
3. A real streamed generation through the backend's thread-run API.
4. Durable run status, event cursor, assistant transcript and thread run history.

It creates a local thread titled `Local model smoke test` and leaves it in the local SQLite database for inspection. It does not call hosted model APIs. The model server and backend must already be running; model generation can take up to `LOCAL_LLM_TIMEOUT_MS`.

This smoke test is intentionally not run in hosted GitHub CI because CI has no access to your Windows machine's Foundry Local process, local GPU or private LAN model gateway. CI continues to run deterministic mocked-model tests and strict typechecks. A successful CI run is not evidence of real inference; the smoke test's successful output on your machine is the required local-model evidence.
