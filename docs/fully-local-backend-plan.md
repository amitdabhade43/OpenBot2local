# Fully local backend: feasibility and implementation plan

## Goal

Run OpenBot without CopilotKit Intelligence, a CopilotKit project key, a CopilotKit license token, hosted model APIs, or cloud conversation/memory services. Keep inference, persistence, identity, streaming, and agent execution on infrastructure controlled by the operator.

This means **no paid CopilotKit service/license dependency at runtime**. It does not mean third-party software has no licenses: PostgreSQL, Bun, CopilotKit OSS packages, AG-UI, and other dependencies remain subject to their respective open-source licenses.

## Important source boundary discovered

The current checkout does not contain the API server implementation that must be changed:

- `docker-compose.yml` runs the server from the published image `ghcr.io/copilotkit/openbot`; the image is pinned through `backend-images.env`.
- `docs/development.md` explicitly says the API server, computer and supervisor run from published images, and that the server's migrations are inside that image.
- The Compose comments say the image is pulled, not built from this checkout.
- `docs/configuration.md` documents mandatory Intelligence API, gateway and runtime-key settings, plus entitlement and capability checks at server startup.
- The repository's `LICENSE` is MIT, but the source checkout's MIT license does not provide the missing server source code. The published image must not be treated as source code that can simply be patched.

Therefore, removing environment checks or changing the PowerShell setup script would **not** produce a working local-only system. The server binary would still require Intelligence and the existing server behavior could not be safely modified from this checkout.

## Recommended technical direction

Build a separately maintained, source-available local backend and migrate the UI to it in controlled slices. Do not spoof entitlements, fake an Intelligence response, or silently disable checks in the existing binary.

### Target topology

- React app: retain the existing UI where practical.
- Local API: TypeScript/Hono service, using the CopilotKit open-source TypeScript runtime and AG-UI contracts where they fit.
- Model provider: OpenAI-compatible local endpoint (Foundry Local, Ollama, llama.cpp, or local LiteLLM).
- PostgreSQL + pgvector: users, sessions, conversations, messages, agent state, memory, embeddings, audit records and job state.
- Local event transport: authenticated SSE/WebSocket streams with persisted event replay and reconnect cursors.
- Local agent runtime: existing AG-UI-compatible agents and MCP tools, with all tool calls routed through authorization and audit middleware.
- Local object storage: filesystem or local S3-compatible storage for attachments and artifacts.
- Local authentication: single-user mode first; optional local users/RBAC later.

### Intelligence replacement contracts

1. **Threads and messages:** stable conversation/thread IDs, transactional message writes, pagination, rename/archive/delete, idempotency, and migrations.
2. **Streaming:** persist run events before/while broadcasting; support reconnect/replay, multiple tabs, cancellation, tool-call events, errors, and completion markers.
3. **Memory:** explicit user/Bot scopes, source and provenance, review/approve/reject, pause/forget/edit, per-user isolation, retrieval ranking, and audit events. Use pgvector plus a local embedding model; never share memory across users or Bots unless explicitly granted.
4. **Entitlements:** remove the dependency by implementing a local feature/configuration policy for the new backend. Do not pretend to be CopilotKit Intelligence or issue fabricated license claims.
5. **Authentication and authorization:** local sessions, roles, Bot grants, tool policies and fail-closed checks. Keep browser/computer/MCP actions behind the policy and audit gateway.
6. **Artifacts and attachments:** local storage, access controls, versioning and cleanup.
7. **Operations:** local health checks, migrations, backups, structured logs and offline startup.

## Implementation sequence and quality gates

### Phase 0 — Source and API inventory

- Pin the app/API contract versions and enumerate every UI call to the existing server and Intelligence gateway.
- Mark each route as required for the initial local chat path, required for full UI parity, or optional/integration-specific.
- Identify which frontend components directly call Intelligence or use Intelligence-only SDK hooks.
- Produce a compatibility matrix before changing the app.

**Gate:** no undocumented endpoint or client dependency remains in the critical chat path.

### Phase 1 — Local chat vertical slice

- Add the local API service, database schema and migrations.
- Implement local sessions (single-user first), threads, messages, AG-UI agent invocation and streaming.
- Configure the UI to use the local API without starting the published OpenBot server image.
- Add deterministic tests for message persistence, stream replay, reconnect, cancellation and concurrent tabs.

**Gate:** stop/restart the stack and verify conversations remain; disable network access and verify chat still works with the local model.

### Phase 2 — Memory

- Add explicit memory lifecycle and review workflow.
- Add local embedding generation and pgvector retrieval.
- Test scope isolation, approval state, deletion/forget semantics, retrieval relevance and prompt-injection resistance.

**Gate:** a memory is recalled only for the correct user/Bot and only after approval where required.

### Phase 3 — Full application parity

- Port remaining REST resources and WebSocket channels used by the UI.
- Port auth/RBAC, channels, bot configuration, tools/MCP grants, approvals, audit, artifacts, routines and computer/supervisor integrations.
- Preserve the existing authorization boundary: no direct browser-to-computer or agent-to-database bypass.

**Gate:** API contract tests and end-to-end UI tests cover each retained feature; unimplemented features are clearly disabled rather than appearing functional.

### Phase 4 — Local-only packaging and validation

- Replace `scripts/start.sh` with a local-stack launcher that starts only source-available services.
- Remove Intelligence CLI provisioning and all Intelligence-only variables from the new local profile.
- Add a network-isolation test that proves no outbound request is required for normal operation.
- Add a model capability/evaluation suite for tool calling, structured output, long context, memory retrieval, and failure recovery.

**Gate:** clean Windows 11 installation, offline restart, no CopilotKit service credentials, no Intelligence containers or outbound Intelligence traffic, and all required tests passing.

## What must not be claimed yet

Until the local backend exists and passes the gates above, this fork is **not** fully local. The existing `scripts/Set-LocalLLM.ps1` only configures local model inference; it still relies on the published server image and Intelligence. Do not use it as a fully local setup.

## Known validation constraint

The previous work could not run PowerShell, Docker, the Windows runtime, or the model from this execution environment. All new backend code must be validated in CI and on the target Windows 11 machine before calling it working.


## Progress update — first vertical slice committed

The first standalone local chat vertical slice now exists under `local-backend/`:

- `local-backend/server.ts`: loopback-only Bun API, SQLite persistence, local OpenAI-compatible streaming and saved-memory context injection.
- `local-backend/index.html`: minimal local chat page served by that API.
- `local-backend/server.test.ts`: focused tests for the page, health, persistence, memory injection, streaming and duplicate run IDs.
- `scripts/start-local-backend.ps1`: Windows launcher that reads the separate `.env.local` settings.
- `.env.local.example`: local model/database settings; `.env.local` and `.local-data/` are ignored by Git.
- Root scripts: `bun run local:backend` and `bun run local:backend:test`.

This is not yet the existing OpenBot UI, nor full feature parity. The current server image, existing app API contract, Bot/tool/computer/approval/artifact features, user authentication, automatic memory lifecycle, vector retrieval and tool execution are not replaced. Do not remove the existing Intelligence-backed deployment until those components are migrated and tested.

### Validation status

The source and focused test suite have been committed, but this execution environment has no Bun or PowerShell runtime, and no local model endpoint. Therefore the tests, TypeScript checks, Windows launcher, and live model inference have **not** been executed here. The first Windows validation must run:

```powershell
bun run local:backend:test
.\scripts\start-local-backend.ps1
```

Then open `http://127.0.0.1:3210/`, create a conversation, save a memory, restart the backend, and confirm the conversation and memory persist and the local model recalls the saved fact.
