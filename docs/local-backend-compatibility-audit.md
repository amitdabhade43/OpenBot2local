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

## Current verified status

- The standalone `local-backend` chat, SQLite persistence, manual memory endpoint and local model streaming are an initial vertical slice.
- The official CopilotKit v2 multi-route runtime is now mounted at `/api/copilotkit` in the local Bun backend. The existing `CopilotProvider` has an opt-in `VITE_OPENBOT_LOCAL_BACKEND_URL` override; its default route remains unchanged.
- `useBotThread` can create and validate threads against local SQLite, and `thread-messages.ts` can restore full, incremental and older-page history from the local history API.
- Runtime transcripts are persisted to SQLite through the runtime's after-request middleware.
- This wires agent discovery and AG-UI run transport plus the conversation thread/history subpath, but does not replace the existing OpenBot API client or authenticated application bootstrap.
- It does not yet implement the full runtime contract, Bot management, MCP execution, approvals, computer/browser services, artifact services, or the other OpenBot API domains.
- Focused tests now include CopilotKit `/info` discovery and route delegation, but they have not been executed in this editing environment. Frontend typecheck/build, Windows startup and real Foundry Local inference also remain unverified. Do not describe the branch as production-ready until these gates pass.

## First implementation gate

The official runtime adapter is now implemented against the repository's pinned `@copilotkit/runtime` 1.92.0 dependency, and the provider has an opt-in URL override. Next, replace the authenticated app bootstrap and the Bot/agent/deployment REST dependencies needed to open the existing conversation route without the published server. Keep the default deployment path unchanged. After that, migrate remaining API domains behind clear capability gates; do not imply Bot/computer/MCP/approval/artifact parity until each browser flow and authorization test exists.
