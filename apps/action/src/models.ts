import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";

// Cloudflare added this model after the pinned Pi catalog was published.
// https://developers.cloudflare.com/workers-ai/models/deepseek-v4.1-flash-1214/
const deepseekFlash: Model<"openai-completions"> = {
  id: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  name: "DeepSeek V4.1 Flash 1214",
  provider: "cloudflare-ai-gateway",
  api: "openai-completions",
  baseUrl: "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/compat",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0.30, output: 1.20, cacheRead: 0.006, cacheWrite: 0 },
  contextWindow: 1_048_576,
  maxTokens: 32_768,
  thinkingLevelMap: { off: "none", minimal: "none", low: "low", medium: "high", high: "high", xhigh: "max", max: "max" },
  compat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: true,
    maxTokensField: "max_completion_tokens",
    supportsStrictMode: false,
    supportsLongCacheRetention: false,
    sendSessionAffinityHeaders: true,
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: "openai",
  },
};

export const registerReviewModels = (runtime: ModelRuntime): void => {
  if (runtime.getModel(deepseekFlash.provider, deepseekFlash.id)) return;
  runtime.registerProvider(deepseekFlash.provider, {
    models: [...runtime.getModels(deepseekFlash.provider), deepseekFlash],
  });
};
