import { DiscoveryGate, type DiscoveryEvidence } from "./discovery.js";
import type { ToolDefinition } from "./tools.js";
import type {
  ChatMessage,
  ChatProvider,
  ClassifierProvider,
  Completion,
} from "./types.js";

interface AgentOptions {
  provider: ChatProvider;
  classifier: ClassifierProvider;
  tools: ToolDefinition[];
  maxDiscoveryAttempts?: number;
}

export interface AgentResult {
  text: string;
  messages: ChatMessage[];
}

export function createAgent({
  provider,
  classifier,
  tools,
  maxDiscoveryAttempts = 2,
}: AgentOptions) {
  const registry = new Map(tools.map((definition) => [definition.spec.function.name, definition]));
  const discovery = new DiscoveryGate(classifier);

  async function run(input: string, history: ChatMessage[]): Promise<AgentResult> {
    const messages: ChatMessage[] = [...history, { role: "user", content: input }];
    const evidence: DiscoveryEvidence[] = [];
    const route = await discovery.route(input, history);

    if (route === "unclear") {
      return respondWithoutTools(
        messages,
        "The request is ambiguous. Ask one concise question that resolves the missing user intent.",
      );
    }

    let discoveryAttempts = 0;

    while (true) {
      const completion = await complete(messages, true);
      appendAssistant(messages, completion);

      if (completion.toolCalls.length === 0) {
        if (route === "general") return { text: completion.text, messages };

        if (evidence.length > 0) {
          const assessment = await discovery.assess(input, completion.text, evidence, history);
          if (discovery.needsClarification(assessment)) {
            console.log("[discovery] status=clarify");
            return respondWithoutTools(
              messages,
              "The collected evidence cannot resolve the user's intent. Ask one concise clarifying question.",
            );
          }
          if (discovery.accepts(assessment)) {
            console.log("[discovery] status=answer");
            return { text: completion.text, messages };
          }
        } else {
          console.log("[discovery] status=inspect_more reason=no-project-evidence");
        }

        if (discoveryAttempts >= maxDiscoveryAttempts) {
          console.log("[discovery] status=limit_reached");
          return respondWithoutTools(
            messages,
            "The discovery attempt limit was reached. Answer concisely using only the collected evidence. State exactly which requested parts remain unsupported or unresolved, and do not invent project details.",
          );
        }

        discoveryAttempts += 1;
        console.log(`[discovery] status=inspect_more attempt=${discoveryAttempts}`);
        messages.push({
          role: "system",
          content: `The previous answer is not ready. ${
            evidence.length === 0
              ? "No project evidence has been collected."
              : "The evidence is incomplete or the answer contains unsupported claims."
          } Inspect the actual project, address the original request, and avoid repeating a generic answer.`,
        });
        continue;
      }

      for (const call of completion.toolCalls) {
        console.log(`\n[harness → ${call.name}]\n${JSON.stringify(call.arguments, null, 2)}`);
        let result: string;
        let succeeded = false;

        try {
          const definition = registry.get(call.name);
          if (!definition) throw new Error(`Unknown tool: ${call.name}`);
          result = await definition.execute(call.arguments);
          succeeded = true;
        } catch (error: unknown) {
          result = `Error: ${error instanceof Error ? error.message : String(error)}`;
        }

        console.log(`\n[${call.name} → harness]\n${result}`);
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: result,
        });

        if (succeeded) {
          evidence.push({
            tool: call.name,
            target: String(call.arguments.path ?? call.arguments.command ?? "."),
            excerpt: result.slice(0, 2_000),
          });
        }
      }
    }
  }

  async function complete(messages: ChatMessage[], includeTools: boolean): Promise<Completion> {
    console.log(`\n[harness → model]\n${JSON.stringify(messages, null, 2)}`);
    const completion = await provider.complete(
      messages,
      includeTools ? { tools: tools.map((definition) => definition.spec) } : {},
    );
    console.log(`\n[model → harness]\n${JSON.stringify(completion, null, 2)}`);
    return completion;
  }

  async function respondWithoutTools(
    messages: ChatMessage[],
    instruction: string,
  ): Promise<AgentResult> {
    messages.push({ role: "system", content: instruction });
    const completion = await complete(messages, false);
    if (completion.toolCalls.length > 0) {
      throw new Error("Qwen requested a tool while the harness requested a text-only response");
    }
    appendAssistant(messages, completion);
    return { text: completion.text, messages };
  }

  return { run };
}

function appendAssistant(messages: ChatMessage[], completion: Completion): void {
  messages.push({
    role: "assistant",
    content: completion.text,
    ...(completion.toolCalls.length > 0 ? { tool_calls: completion.toolCalls } : {}),
  });
}
