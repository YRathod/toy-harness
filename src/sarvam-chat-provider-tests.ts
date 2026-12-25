import { assertEqual, type TestCase } from "./harness.js";
import { SarvamChatProvider } from "./sarvam-chat-provider.js";
import type { ChatMessage } from "./types.js";

export const sarvamChatProviderTests: TestCase[] = [
  {
    name: "Sarvam chat maps native tool calls and OpenAI-compatible history",
    run: async () => {
      let requestUrl = "";
      let requestHeaders: Headers | undefined;
      let requestBody: {
        model?: unknown;
        messages?: Array<Record<string, unknown>>;
        max_tokens?: unknown;
        reasoning_effort?: unknown;
      } = {};
      const fetchMock: typeof fetch = async (input, init) => {
        requestUrl = String(input);
        requestHeaders = new Headers(init?.headers);
        requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                reasoning: "Inspect the target first.",
                tool_calls: [
                  {
                    id: "call-native-1",
                    type: "function",
                    function: {
                      name: "read_file",
                      arguments: '{"path":"src/agent.ts"}',
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 42, completion_tokens: 7 },
        });
      };
      const provider = new SarvamChatProvider({
        apiKey: "test-key",
        baseUrl: "https://api.sarvam.ai/v2/",
        fetch: fetchMock,
      });
      const history: ChatMessage[] = [
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call-previous",
              name: "search_files",
              arguments: { query: "registry", path: "src" },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call-previous",
          name: "search_files",
          content: "src/agent.ts:42: registry",
        },
      ];

      const result = await provider.complete(history);

      assertEqual(requestUrl, "https://api.sarvam.ai/v2/chat/completions");
      assertEqual(requestHeaders?.get("api-subscription-key"), "test-key");
      assertEqual(requestBody.model, "qwen38-27b");
      assertEqual(requestBody.max_tokens, 1024);
      assertEqual(requestBody.reasoning_effort, "high");
      const previousCall = requestBody.messages?.[0]?.tool_calls;
      assertEqual(Array.isArray(previousCall), true);
      const serialized = Array.isArray(previousCall) ? previousCall[0] : undefined;
      assertEqual(serialized?.type, "function");
      const fn = serialized?.function as { name?: unknown; arguments?: unknown } | undefined;
      assertEqual(fn?.name, "search_files");
      assertEqual(fn?.arguments, '{"query":"registry","path":"src"}');
      assertEqual(result.thinking, "Inspect the target first.");
      assertEqual(result.thinkingSignature, "reasoning");
      assertEqual(result.toolCalls.length, 1);
      assertEqual(result.toolCalls[0]?.id, "call-native-1");
      assertEqual(result.toolCalls[0]?.name, "read_file");
      assertEqual(result.toolCalls[0]?.arguments.path, "src/agent.ts");
      assertEqual(result.usage.inputTokens, 42);
      assertEqual(result.usage.outputTokens, 7);
    },
  },
  {
    name: "Sarvam chat marks malformed native arguments without executing them",
    run: async () => {
      const provider = new SarvamChatProvider({
        apiKey: "test-key",
        fetch: async () =>
          jsonResponse({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call-bad",
                      type: "function",
                      function: { name: "edit_file", arguments: "{bad json" },
                    },
                  ],
                },
              },
            ],
          }),
      });

      const result = await provider.complete([{ role: "user", content: "Edit the file" }]);

      assertEqual(result.toolCalls.length, 0);
      assertEqual(result.malformed?.message.includes("invalid tool call"), true);
      assertEqual(result.malformed?.rawText.includes("call-bad"), true);
    },
  },
  {
    name: "Sarvam chat rejects a missing API key before making a request",
    run: async () => {
      let called = false;
      const provider = new SarvamChatProvider({
        apiKey: "",
        fetch: async () => {
          called = true;
          return new Response();
        },
      });
      let message = "";
      try {
        await provider.complete([{ role: "user", content: "Hello" }]);
      } catch (error: unknown) {
        message = error instanceof Error ? error.message : String(error);
      }
      assertEqual(message, "Set SARVAM_API_KEY before using SarvamChatProvider");
      assertEqual(called, false);
    },
  },
];

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
