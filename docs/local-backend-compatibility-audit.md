# Fully local OpenBot: frontend/runtime compatibility audit

## Purpose

This audit records the actual integration boundary that must be replaced to run this OpenBot fork without CopilotKit Intelligence or a subscription/licence service. It is intentionally separate from the standalone local chat vertical slice.

## Findings verified in this repository

### Browser runtime

- The authenticated application mounts `CopilotProvider` from `app/src/lib/copilot/provider.tsx`.
- That provider uses `CopilotKitProvider` from `@copilotkit/react-core/v2`.
- Its runtime URL is `/api/copilotkit`, with session cookies, organization headers, client capability headers, time-zone properties and optional generative-UI configuration.
- The provider also registers a large set of frontend tool and activity renderers: computer, coding, artifacts, memory, Bot offers, handoffs, orchestration, browser, skills, plans, files and other OpenBot-specific experiences.
- `app/src/lib/copilot/approval-context.ts` captures real AG-UI run input and associates approval requests with the originating run. A replacement must preserve run/thread/tool-call identity and must not bypass this gate.
- `app/src/lib/copilot/bot-thread.ts` currently creates and validates conversation threads through the generated Conversations API. Replacing only the runtime URL will not replace this persistence contract.

### API and deployment boundary

- The app's general API transport is centralized in `app/src/lib/client.ts`, but the app uses many generated API operations beyond chat.
- `docker-compose.yml` defines a PostgreSQL/pgvector data service and object storage, and the full server is supplied by published backend images.
- `backend-images.env` pins the OpenBot server image tag. The source checkout does not contain the complete server implementation that image runs.
- The root workspace already depends on `@copilotkit/runtime` as a development dependency and the app depends on `@copilotkit/react-core`. These SDK packages are not, by themselves, proof that a paid Intelligence service is required. The missing piece is the OpenBot server implementation and its integration with OpenBot's many API domains.

## Required replacement design

1. **Local runtime adapter:** implement the `/api/copilotkit` runtime contract expected by the installed React SDK and AG-UI client. Preserve thread/run IDs, agent discovery, streaming events, errors, aborts and tool-call messages.
2. **Local model adapter:** use the configured OpenAI-compatible local endpoint. Keep model/provider selection in local configuration; do not require a hosted model key.
3. **Local data services:** implement persistent conversations, Bot definitions, grants, memories, artifacts and audit events with a documented local database schema and migrations.
4. **Tool execution:** use an explicit tool registry. Separate read-only tools from write/side-effect tools. Write operations must pass through the existing human approval experience and server-side authorization.
5. **MCP:** connect to configured local MCP servers and enforce per-Bot tool grants and approval policies on the server. Never expose unrestricted shell or filesystem access by default.
6. **Realtime:** provide local event transport for conversation updates, approvals, artifacts and background runs.
7. **Feature gates:** replace subscription/entitlement checks with explicit local capability configuration. Do not fabricate hosted service responses or silently mark unsupported features as available.
8. **Frontend migration:** preserve existing React components and generated API contracts where possible. Migrate one API domain at a time, retaining a clear local-mode switch until parity is proven.

## Compatibility rule

A local runtime endpoint alone is not full OpenBot parity. The existing frontend also calls the OpenBot REST APIs and realtime services. A feature is complete only when its browser flow, backend authorization, persistence, restart behaviour and automated regression tests work without contacting CopilotKit Intelligence or another hosted service.

## Current implementation status

- The local Bun backend serves the official CopilotKit v2 runtime at `/api/copilotkit`, backed by the configured OpenAI-compatible local model endpoint.
- The existing app can opt into the local runtime and SQLite thread-history APIs through `app/.env.local`. Its Vite `/api` proxy can target the local backend port with `SERVER_PORT=3210`.
- The local personal-edition profile and deployment APIs let the existing auth guard use a single local owner identity without a hosted identity provider.
- The initial REST compatibility surface now includes Bot list/detail/create/update/delete, single-Bot conversation create/list/read/rename/pin/delete, mark-read position, and conversation-thread create/check. Bot updates refresh the registered local agent prompt; deleted Bots are removed from runtime discovery while their existing conversations remain readable but inactive. Conversation metadata and read positions persist in SQLite, and runtime transcript persistence updates the conversation preview.
- Local Bot IDs are registered with the CopilotKit runtime so newly created local Bots can resolve to the local model agent.
- The local backend tests cover these routes and persistence paths. GitHub Actions also typechecks the backend and app; the current run must be checked before claiming those new gates passed.
- This is not full OpenBot parity. Skills, approvals, attachments, computer/browser services, MCP execution, artifacts, websocket events, and many other REST APIs remain unimplemented. Multi-Bot group conversations are explicitly refused until ordered multi-agent execution, cancellation, failure recovery, and transcript attribution are implemented. The current local agent provides model chat, not the full server-side tool execution stack. Generative UI remains disabled until its structured output, component validation, event lifecycle, and interaction round-trip are implemented locally.
- A passing CI run does not establish a successful Windows startup or real Foundry Local inference test. Those still need to be run on the target machine.

## Next implementation gate

The first app bootstrap, Bot discovery, conversation roster/create/read and local thread-history paths are in place. The next gate is a real end-to-end browser run against the local backend: load the home screen, create a one-Bot conversation, stream a response from the local model, reload and recover its transcript. Then add the local tool registry with explicit approval boundaries, followed by the generative-UI protocol and multi-Bot group orchestration. Keep group conversations and unsupported tool/computer features visibly unavailable until their API, execution, authorization, failure handling and browser flows are implemented and tested.
