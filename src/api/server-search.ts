import type { StreamOptions } from "@earendil-works/pi-ai";

type PayloadHook = NonNullable<StreamOptions["onPayload"]>;
type Payload = Record<string, unknown>;

function record(value: unknown): Payload {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an object in the Pi webSearch payload.");
  }
  return value as Payload;
}

function append(body: Payload, tool: Payload) {
  const tools = body.tools ?? [];
  if (!Array.isArray(tools)) throw new Error("Invalid Pi tools array.");
  return { ...body, tools: [...tools, tool] };
}

// Match the provider AND the wire protocol. OpenAI-compatible transports alone
// are not evidence that a model endpoint supports any hosted tools.
export function serverSearchHook(provider: string, api: string, model: string): PayloadHook | undefined {
  const id = provider.toLowerCase();
  const qwen = ["alibaba", "dashscope", "qwen", "alibaba-cn"].includes(id);
  const hosted = (tool: Payload): PayloadHook => payload => append(record(payload), tool);
  switch (api) {
    case "openai-responses":
      if (qwen || ["openai", "xai"].includes(id)) return hosted({ type: "web_search" });
      if (id === "deepseek") return hosted({ type: "deepseek_web_search" });
      break;
    case "openai-completions":
      if (qwen) return payload => ({ ...record(payload), enable_search: true });
      if (id === "deepseek") return hosted({ type: "deepseek_web_search" });
      break;
    case "anthropic-messages":
      if (id === "anthropic") return hosted({ type: "web_search_20250305", name: "web_search" });
      break;
    case "mistral-conversations":
      if (id === "mistral") return hosted({ type: "web_search" });
      break;
    case "google-generative-ai":
      // Pi uses GenerateContent, not Interactions. Mixed client/server tools
      // require a supporting model and the server invocation flag.
      if (id !== "google" || !/^gemini-[34](?:[.-]|$)/i.test(model)) break;
      return payload => {
        const body = record(payload);
        const config = record(body.config);
        return { ...body, config: {
          ...append(config, { googleSearch: {} }),
          toolConfig: { ...record(config.toolConfig ?? {}), includeServerSideToolInvocations: true },
        }};
      };
  }
  return undefined;
}
