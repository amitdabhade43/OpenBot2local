# Backend replacement decision: fully local OpenBot

## Decision

Build and own the OpenBot API backend in this repository. Do not use
`ghcr.io/copilotkit/openbot` as the runtime backend for the fully-local edition.

The upstream image is useful as a reference deployment and for understanding
service boundaries, but it is a published server binary/image rather than a
source build target in this checkout. The repository's Dockerfiles build agent
harnesses and related services; there is no Dockerfile that builds the complete
OpenBot API server.

## Why not depend on the upstream image

The upstream server requires all of the following Intelligence settings at
startup: `INTELLIGENCE_API_URL`, `INTELLIGENCE_GATEWAY_WS_URL`, and
`CPK_INTELLIGENCE_API_KEY` (or its legacy key). Its documented local
Intelligence evaluation stack is a preview for macOS with Docker Desktop,
requires a CopilotKit account, and issues a renewable evaluation license.
Production self-hosted Intelligence is a separately licensed offering. This
does not meet the requirement for a Windows-friendly, no-subscription,
no-Intelligence-license installation.

We will not bypass license checks, spoof entitlements, or reverse-engineer a
published binary. We will implement the required API behavior against the
public OpenAPI contracts and the existing frontend's actual call patterns.

## Target architecture

- **API server:** TypeScript + Bun + Hono (or the existing repository's
  compatible HTTP stack), with a versioned `/api/v2` compatibility surface.
- **Storage:** SQLite for single-user/local mode, with migrations and an
  explicit repository layer. Keep the storage boundary portable to PostgreSQL
  if multi-user/team mode is added later.
- **Authentication:** explicit local single-user mode, loopback-only by
  default, with a local session/cookie and CSRF protections for browser writes.
  Do not pretend to provide enterprise SSO or multi-tenant authorization.
- **LLM:** OpenAI-compatible adapter pointed at Foundry Local or another local
  endpoint; discover model IDs from `/models` rather than hardcoding one.
- **Agent runtime:** local CopilotKit v2/AG-UI runtime; tool execution stays
  behind a local registry and explicit approval policies.
- **Persistence:** local conversations, event transcripts, user preferences,
  memories, Bot definitions, grants, approvals, audit events, and artifacts
  stored locally.
- **Computer/browser:** separately isolated local service; no unrestricted
  host shell or filesystem access. Side effects pass through authorization,
  approval and audit.

## Implementation order

1. Make the existing application boot in local single-user mode without
   cloud sign-in, organization provisioning, or the published API server.
2. Implement local sessions and the core conversation/Bot APIs needed by the
   existing chat route; keep the existing frontend and its route structure.
3. Implement persistent threads, messages, run events, memories and local
   model configuration end to end.
4. Add Bot definitions, skills, tool registry, grants, approval gates and
   append-only audit history.
5. Add artifact storage and the isolated computer/browser service.
6. Implement remaining admin, collaboration and integration API domains only
   where they are needed; clearly gate unsupported team/cloud features.
7. Add Windows PowerShell startup, health checks, migration/backup tooling,
   integration tests and a reproducible local build.

## Completion criteria

A feature is complete only when its existing frontend flow works against the
local API, data survives restart, authorization/approval behavior is tested,
and no request for that flow reaches a CopilotKit-hosted or OpenBot-hosted
service. A green unit test or a mocked endpoint alone is not sufficient.

## Known scope boundary

The OpenBot API specification describes many domains. This is a substantial
backend replacement, not a Dockerfile-only change. We will implement a usable
single-user local edition first and will not claim full parity for channels,
SSO, team collaboration, managed integrations, or isolated computer features
until those flows are actually implemented and tested.