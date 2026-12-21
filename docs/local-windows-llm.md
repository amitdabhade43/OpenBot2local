# Windows + locally hosted LLM

This guide configures OpenBot to use an OpenAI-compatible model endpoint hosted on the Windows machine or on your LAN. It does not replace CopilotKit Intelligence: the current OpenBot server still requires a compatible Intelligence deployment and its entitlement/key for durable conversations, memory, and realtime streaming.

## Supported endpoint choices

| Runtime | Endpoint to configure from OpenBot containers | Example model id |
| --- | --- | --- |
| Foundry Local on the Windows host | `http://host.docker.internal:52072/v1` | `local-coder` |
| Ollama on the Windows host (OpenAI-compatible API) | `http://host.docker.internal:11434/v1` | The exact model id returned by `/v1/models` |
| llama.cpp server on the Windows host | `http://host.docker.internal:8080/v1` | The model id configured in llama.cpp |
| LiteLLM / other LAN gateway | `http://10.32.58.51:4000/v1` (replace with your reachable gateway) | The exact routed model alias |

Use the actual model id advertised by your endpoint. The sample `local-coder` alias is a configuration example, not a model that OpenBot downloads.

## Configure

1. Start the model server on Windows and verify it responds to `GET /models` (some servers expose `GET /v1/models`; include `/v1` in the base URL as shown).
2. From the repository root, run:

   ```powershell
   .\scripts\Set-LocalLLM.ps1
   ```

   Foundry Local is the default. To use another endpoint:

   ```powershell
   .\scripts\Set-LocalLLM.ps1 -BaseUrl "http://host.docker.internal:11434/v1" -Model "qwen2.5-coder:14b"
   ```

   To use your LAN LiteLLM gateway:

   ```powershell
   .\scripts\Set-LocalLLM.ps1 -BaseUrl "http://10.32.58.51:4000/v1" -Model "local-coder" -ApiKey "YOUR_GATEWAY_KEY"
   ```

   For an endpoint that does not require authentication, the default placeholder key `local-only` is normally harmless. Use the key your gateway expects when authentication is enabled. The script never prints the key.

3. Fill the Intelligence variables in `.env` using the locally self-hosted Intelligence setup and license/key instructions in the upstream OpenBot documentation. Do not use a fake Intelligence URL or project key: OpenBot validates the entitlement and required Intelligence operations during startup.
4. Start the stack:

   ```powershell
   .\scripts\start-local.ps1
   ```

5. Open `http://localhost:3010`. In the app, check the Bot's selected model. If a Bot has an explicit model saved in its own configuration, select the local model in the model picker or update that Bot's model setting.

## Docker networking on Windows

OpenBot's API server and agent engines run in containers. Inside those containers, `localhost` means the container itself, not Windows. Use `host.docker.internal` for a model server listening on the Windows host. Do not bind the model server only to a container's loopback address.

For a model gateway on another machine, use its LAN-reachable address and ensure Windows Firewall/network policy permits the Docker Desktop VM or containers to reach it. Do not expose an unauthenticated model endpoint to untrusted networks.

## What remains dependent on Intelligence

The current upstream server requires CopilotKit Intelligence for thread persistence, memory, realtime events and entitlement checks. Configuring a local model only makes inference local; it does not make the entire OpenBot stack independent of Intelligence. The Intelligence component has separate licensing and deployment requirements. See the upstream [license](../LICENSE), [README](../README.md), and [configuration guide](configuration.md).

## Troubleshooting

- **Connection refused / timeout:** confirm the model server is running and reachable from a Docker container; use `host.docker.internal`, not `127.0.0.1`.
- **Model not found:** run the endpoint's models-list request and use the exact returned model id in `-Model`.
- **401 / 403:** configure the provider key expected by the endpoint.
- **Tool calls fail although text works:** check whether the selected model/server supports OpenAI Chat Completions tool calling. This setup forces the compatible Chat Completions path.
- **OpenBot refuses startup mentioning Intelligence:** complete the separate Intelligence URL, gateway URL, project key/license and compatibility setup. The local LLM settings do not bypass those checks.
- **A Bot still uses another model:** check its saved model selection and the tenant package's model defaults; an explicit per-Bot choice may take precedence in the UI.

## Security

Keep real API keys in your ignored local `.env`, never commit them. The sample values in this repository are placeholders. Keep the model endpoint bound to loopback/LAN as appropriate, use authentication on shared gateways, and do not disable OpenBot's action approval or policy controls to make local inference work.
