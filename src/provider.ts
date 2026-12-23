import { randomUUID } from "node:crypto";
import type {
  ChatMessage,
  ChatProvider,
  CompleteOptions,
  Completion,
  JsonObject,
  ToolCall,
} from "./types.js";

export class QwenProvider implements ChatProvider {
  private readonly baseUrl: string;

  constructor(baseUrl = process.env.QWEN_BASE_URL ?? "http://127.0.0.1:8000") {
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  async complete(messages: ChatMessage[], options: CompleteOptions = {}): Promise<Completion> {
    let response: Response;

    try {
      response = await fetch(`${this.baseUrl}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages,
          tools: options.tools,
          max_new_tokens: options.maxNewTokens ?? 1024,
          temperature: options.temperature ?? 0.2,
        }),
        signal: AbortSignal.timeout(300_000),
      });
    } catch (cause) {
      throw new Error(
        `Cannot reach Qwen at ${this.baseUrl}. Start it with npm run model:serve.`,
        { cause },
      );
    }

    const result = (await response.json()) as {
      text?: unknown;
      usage?: { input_tokens?: unknown; output_tokens?: unknown };
      error?: unknown;
    };
    if (!response.ok) {
      throw new Error(`Qwen request failed (${response.status}): ${String(result.error)}`);
    }
    if (typeof result.text !== "string") {
      throw new Error("Qwen returned an invalid response");
    }

    return {
      ...parseCompletion(result.text),
      usage: {
        inputTokens: Number(result.usage?.input_tokens ?? 0),
        outputTokens: Number(result.usage?.output_tokens ?? 0),
      },
    };
  }
}

export function parseCompletion(text: string): Omit<Completion, "usage"> {
  const toolCalls: ToolCall[] = [];
  const pattern = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;

  try {
    for (const match of text.matchAll(pattern)) {
      const parsed = JSON.parse(match[1]) as { name?: unknown; arguments?: unknown };
      if (typeof parsed.name !== "string" || !isJsonObject(parsed.arguments)) {
        throw new Error("Invalid tool-call shape");
      }
      toolCalls.push({
        id: `call_${randomUUID()}`,
        name: parsed.name,
        arguments: parsed.arguments,
      });
    }
  } catch (cause) {
    return malformed(text, `Qwen returned an invalid tool call: ${String(cause)}`);
  }

  const remaining = text.replace(pattern, "");
  if (remaining.includes("<tool_call>") || remaining.includes("</tool_call>")) {
    return malformed(text, "Qwen returned an unclosed tool call");
  }

  return { text: remaining.trim(), toolCalls };
}

function malformed(text: string, message: string): Omit<Completion, "usage"> {
  return { text: "", toolCalls: [], malformed: { message, rawText: text } };
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
