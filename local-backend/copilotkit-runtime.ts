import {
  BuiltInAgent,
  CopilotRuntime,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";

export type LocalRuntimeConfig = {
  modelBaseUrl: string;
  modelName: string;
  apiKey: string;
};

/**
 * Creates the supported CopilotKit v2 multi-route runtime on the local machine.
 *
 * The runtime is self-hosted and uses the same OpenAI-compatible endpoint as the
 * standalone local chat. CopilotKit Intelligence is deliberately not configured.
 */
export function createLocalCopilotRuntime(config: LocalRuntimeConfig) {
  const baseUrl = config.modelBaseUrl.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error("LOCAL_LLM_BASE_URL must be an absolute HTTP(S) URL.");
  }
  if (!config.modelName.trim()) {
    throw new Error("LOCAL_LLM_MODEL must contain the model ID reported by the local endpoint.");
  }

  // BuiltInAgent resolves OpenAI-compatible hosts through OPENAI_BASE_URL and
  // selects Chat Completions for non-OpenAI hosts. Force chat mode explicitly:
  // Foundry Local and most local inference servers do not implement /responses.
  process.env.OPENAI_BASE_URL = baseUrl;
  process.env.OPENAI_API_KEY = config.apiKey || "local-only";
  process.env.COPILOTKIT_OPENAI_API = "chat";

  const agent = new BuiltInAgent({
    model: `openai:${config.modelName}`,
    apiKey: config.apiKey || "local-only",
    prompt: [
      "You are the assistant in a self-hosted OpenBot installation.",
      "Use the information and tools actually provided to you; do not invent tool results.",
      "Be clear about uncertainty and never claim an action succeeded unless its result confirms success.",
    ].join("\n"),
    maxSteps: 1,
  });

  const runtime = new CopilotRuntime({
    agents: { default: agent },
  });

  return createCopilotRuntimeHandler({
    runtime,
    basePath: "/api/copilotkit",
    cors: true,
  });
}
