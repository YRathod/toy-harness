import { assertEqual, type TestCase } from "./harness.js";
import { parseCompletion } from "./provider.js";

export const providerTests: TestCase[] = [
  {
    name: "Qwen parses multiple complete tool calls",
    run: () => {
      const result = parseCompletion(
        'Before<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call><tool_call>{"name":"read_file","arguments":{"path":"b.ts"}}</tool_call>',
      );
      assertEqual(result.text, "Before");
      assertEqual(result.toolCalls.length, 2);
      assertEqual(result.toolCalls[0]?.name, "read_file");
      assertEqual(result.toolCalls[1]?.arguments.path, "b.ts");
      assertEqual(result.malformed, undefined);
    },
  },
  {
    name: "Qwen marks an unclosed tool call as malformed",
    run: () => {
      const raw = '<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}';
      const result = parseCompletion(raw);
      assertEqual(result.toolCalls.length, 0);
      assertEqual(result.malformed?.rawText, raw);
      assertEqual(result.malformed?.message.includes("unclosed"), true);
    },
  },
  {
    name: "Qwen marks invalid JSON and call shapes as malformed",
    run: () => {
      const inputs = [
        "<tool_call>{bad json}</tool_call>",
        '<tool_call>{"name":"read_file"}</tool_call>',
      ];
      for (const input of inputs) {
        const result = parseCompletion(input);
        assertEqual(result.toolCalls.length, 0);
        assertEqual(result.malformed?.rawText, input);
      }
    },
  },
];
