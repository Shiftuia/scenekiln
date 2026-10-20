import { openRouterClient } from "../openrouter/client.js";
import { completeChat } from "./chat-body.js";
import type { LLMCompletionRequest, LLMProvider } from "./provider.js";

export class OpenRouterProvider implements LLMProvider {
  constructor(
    private readonly apiKey: string,
    private readonly getModel: () => string,
  ) {}

  async complete(request: LLMCompletionRequest): Promise<string> {
    const model = request.model?.trim() || this.getModel();
    return completeChat("openrouter", model, request, (body) => openRouterClient.chatCompletion(this.apiKey, body), [this.apiKey], request.retryOpts);
  }
}
