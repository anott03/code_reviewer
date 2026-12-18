import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { registerReviewModels } from "../../apps/action/src/models.js";
import { defaultReviewConfiguration } from "../../packages/contracts/src/config.js";

describe("review model catalog", () => {
  it("resolves the default model offline without dropping existing models", async () => {
    const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false, modelsPath: null });
    const provider = "cloudflare-ai-gateway";
    const originalIds = runtime.getModels(provider).map((model) => model.id);
    registerReviewModels(runtime);
    registerReviewModels(runtime);
    const model = runtime.getModel(provider, defaultReviewConfiguration.model.slice(provider.length + 1));
    expect(model).toMatchObject({
      id: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
      api: "openai-completions",
      reasoning: true,
      contextWindow: 1_048_576,
    });
    expect(runtime.getModels(provider).map((entry) => entry.id)).toEqual(expect.arrayContaining(originalIds));
  });
});
