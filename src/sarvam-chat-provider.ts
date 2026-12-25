import { randomUUID } from "node:crypto";
import { parseCompletion } from "./provider.js";
import type {
  ChatMessage,
  ChatProvider,
  CompleteOptions,
  Completion,
  JsonObject,
  ToolCall,
} from "./types.js";

export interface SarvamChatProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  reasoningEffort?: "none" | "low" | "high" | "max";
  fetch?: typeof fetch;
}

export class SarvamChatProvider implements ChatProvider {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly reasoningEffort: "none" | "low" | "high" | "max";
  private readonly fetchImpl: typeof fetch;

  constructor(options: SarvamChatProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.SARVAM_API_KEY;
    this.baseUrl = (
      options.baseUrl ?? process.env.SARVAM_BASE_URL ?? "https://api.sarvam.ai/v2"
    ).replace(/\/+$/, "");
    this.model = options.model ?? process.env.SARVAM_CHAT_MODEL ?? "qwen38-27b";
    this.reasoningEffort = options.reasoningEffort ?? "high";
    this.fetchImpl = options.fetch ?? fetch;
  }

  async complete(messages: ChatMessage[], options: CompleteOptions = {}): Promise<Completion> {
    if (!this.apiKey) throw new Error("Set SARVAM_API_KEY before using SarvamChatProvider");

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-subscription-key": this.apiKey,
        },
        body: JSON.stringify({
          model: this.model,
          messages: messages.map(toApiMessage),
          tools: options.tools,
          max_tokens: options.maxNewTokens ?? 1024,
          temperature: options.temperature ?? 0.2,
          reasoning_effort: this.reasoningEffort,
        }),
        signal: AbortSignal.timeout(300_000),
      });
    } catch (cause) {
      throw new Error(`Cannot reach Sarvam chat at ${this.baseUrl}`, { cause });
    }

    const result = (await response.json()) as unknown;
    if (!response.ok) {
      throw new Error(`Sarvam chat request failed (${response.status}): ${errorMessage(result)}`);
    }
    return parseChatCompletion(result);
  }
}

function toApiMessage(message: ChatMessage): JsonObject {
  if (!message.tool_calls || message.tool_calls.length === 0) return { ...message };
  return {
    role: message.role,
    content: message.content || null,
    tool_calls: message.tool_calls.map((call) => ({
      id: call.id,
      type: "function",
      function: {
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      },
    })),
  };
}

function parseChatCompletion(value: unknown): Completion {
  if (!isRecord(value) || !Array.isArray(value.choices) || !isRecord(value.choices[0])) {
    throw new Error("Sarvam chat returned an invalid response");
  }
  const choice = value.choices[0];
  if (!isRecord(choice.message)) throw new Error("Sarvam chat returned an invalid message");
  const message = choice.message;
  const content = typeof message.content === "string" ? message.content : "";
  const thinking = parseThinking(message);
  const parsed = parseCompletion(content);
  if (parsed.malformed) {
    return { ...parsed, ...thinking, usage: { inputTokens: 0, outputTokens: 0 } };
  }

  const nativeCalls: ToolCall[] = [];
  if (message.tool_calls !== undefined) {
    if (!Array.isArray(message.tool_calls)) {
      return malformedCompletion(value, "Sarvam chat returned invalid tool calls");
    }
    for (const call of message.tool_calls) {
      try {
        if (!isRecord(call) || !isRecord(call.function)) throw new Error("Invalid tool-call shape");
        if (typeof call.function.name !== "string" || typeof call.function.arguments !== "string") {
          throw new Error("Invalid tool-call shape");
        }
        const args = JSON.parse(call.function.arguments) as unknown;
        if (!isRecord(args)) throw new Error("Invalid tool-call arguments");
        nativeCalls.push({
          id: typeof call.id === "string" ? call.id : `call_${randomUUID()}`,
          name: call.function.name,
          arguments: args,
        });
      } catch (cause) {
        return malformedCompletion(value, `Sarvam chat returned an invalid tool call: ${String(cause)}`);
      }
    }
  }

  const usage = isRecord(value.usage) ? value.usage : {};
  return {
    text: parsed.text,
    toolCalls: [...parsed.toolCalls, ...nativeCalls],
    ...thinking,
    usage: {
      inputTokens: tokenCount(usage.prompt_tokens),
      outputTokens: tokenCount(usage.completion_tokens),
    },
  };
}

function parseThinking(message: JsonObject): Pick<Completion, "thinking" | "thinkingSignature"> {
  for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
    const value = message[field];
    if (typeof value === "string") return { thinking: value, thinkingSignature: field };
  }
  return {};
}

function malformedCompletion(value: unknown, message: string): Completion {
  return {
    text: "",
    toolCalls: [],
    malformed: { message, rawText: JSON.stringify(value) },
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function errorMessage(value: unknown): string {
  if (!isRecord(value)) return "Unknown provider error";
  if (typeof value.error === "string") return value.error;
  if (typeof value.message === "string") return value.message;
  if (isRecord(value.error) && typeof value.error.message === "string") {
    return value.error.message;
  }
  return "Unknown provider error";
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
