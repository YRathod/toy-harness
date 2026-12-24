import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertEqual, type TestCase } from "./harness.js";
import { createRunArtifactPaths, tryWriteRunAnalysis, writeRunAnalysis } from "./run-analysis.js";
import type { ChatMessage, ChatProvider, CompleteOptions, Completion } from "./types.js";

interface AnalysisCall {
  messages: ChatMessage[];
  options?: CompleteOptions;
}

export const runAnalysisTests: TestCase[] = [
  {
    name: "run artifacts share one identifier with separate log and analysis extensions",
    run: () => {
      const paths = createRunArtifactPaths("docs/runs");
      const logName = paths.logPath.split(/[\\/]/).at(-1)!;
      const analysisName = paths.analysisPath.split(/[\\/]/).at(-1)!;
      assertEqual(logName.endsWith(".log"), true);
      assertEqual(analysisName.endsWith(".analysis.md"), true);
      assertEqual(analysisName.startsWith(logName.slice(0, -4)), true);
      assertEqual(logName.startsWith(analysisName.slice(0, -12)), true);
    },
  },
  {
    name: "disabled run analysis writes nothing and makes no provider call",
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), "run-analysis-disabled-"));
      const calls: AnalysisCall[] = [];
      try {
        const path = await writeRunAnalysis({
          enabled: false,
          provider: fakeProvider(calls),
          request: "Explain the project",
          messages: [],
          returned: true,
          outputDirectory: directory,
        });
        assertEqual(path, undefined);
        assertEqual(calls.length, 0);
        assertEqual((await readdir(directory)).length, 0);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: "successful run analysis is deterministic and distinguishes recovered errors",
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), "run-analysis-success-"));
      const calls: AnalysisCall[] = [];
      const outputPath = join(directory, "custom.analysis.md");
      try {
        const path = await writeRunAnalysis({
          enabled: true,
          provider: fakeProvider(calls),
          request: "Read the implementation",
          messages: toolSteps(),
          returned: true,
          finalText: "The implementation is complete.",
          outputDirectory: directory,
          outputPath,
        });
        assertEqual(path, outputPath);
        const report = await readFile(path!, "utf8");
        assertEqual(calls.length, 0);
        assertEqual(report.includes("Status: deterministic\n"), true);
        assertEqual(report.includes("S1 `read_file` `src/missing.ts` — error"), true);
        assertEqual(report.includes("S2 `read_file` `src/agent.ts` — success"), true);
        assertEqual(report.includes("Terminal blocker: none"), true);
        assertEqual(report.includes("## 5-Whys"), false);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: "run analysis reports tokens by stage and tool statistics",
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), "run-analysis-telemetry-"));
      const calls: AnalysisCall[] = [];
      try {
        const path = await writeRunAnalysis({
          enabled: true,
          provider: fakeProvider(calls),
          request: "Read the implementation",
          messages: toolSteps(),
          returned: true,
          telemetry: {
            modelTurns: [
              {
                phase: "discover",
                inputTokens: 100,
                outputTokens: 10,
                toolCalls: ["read_file"],
              },
              {
                phase: "discover",
                inputTokens: 120,
                outputTokens: 20,
                toolCalls: ["read_file"],
              },
              { phase: "implement", inputTokens: 80, outputTokens: 20, toolCalls: [] },
            ],
          },
          outputDirectory: directory,
        });
        const report = await readFile(path!, "utf8");
        assertEqual(report.includes("## Token Usage"), true);
        assertEqual(report.includes("| discover | 2 | 220 | 30 | 250 |"), true);
        assertEqual(report.includes("| implement | 1 | 80 | 20 | 100 |"), true);
        assertEqual(report.includes("| Total | 3 | 300 | 50 | 350 |"), true);
        assertEqual(report.includes("| read_file | 2 | 1 | 1 | 220 | 30 |"), true);
        assertEqual(calls.length, 0);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: "blocked run analysis makes one tool-free model call",
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), "run-analysis-blocked-"));
      const calls: AnalysisCall[] = [];
      try {
        const path = await writeRunAnalysis({
          enabled: true,
          provider: fakeProvider(calls),
          request: "Implement the request",
          messages: toolSteps(),
          returned: true,
          blockedReason: "Candidate retry limit reached",
          outputDirectory: directory,
        });
        const report = await readFile(path!, "utf8");
        assertEqual(calls.length, 1);
        assertEqual(calls[0]?.options?.tools, undefined);
        assertEqual(calls[0]?.options?.maxNewTokens, 600);
        assertEqual(report.includes("Status: model"), true);
        assertEqual(report.includes("| analysis | 1 | 0 | 0 | 0 |"), true);
        assertEqual(report.includes("1. Discovery remained incomplete [S1]."), true);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: "analysis provider failure produces an honest deterministic fallback",
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), "run-analysis-fallback-"));
      const calls: AnalysisCall[] = [];
      const provider: ChatProvider = {
        complete: async (messages, options) => {
          calls.push({ messages, options });
          throw new Error("Analysis unavailable");
        },
      };
      try {
        const path = await writeRunAnalysis({
          enabled: true,
          provider,
          request: "Implement the request",
          messages: toolSteps(),
          returned: true,
          blockedReason: "Candidate retry limit reached",
          outputDirectory: directory,
        });
        const report = await readFile(path!, "utf8");
        assertEqual(calls.length, 1);
        assertEqual(report.includes("Status: deterministic fallback (Analysis unavailable)"), true);
        assertEqual(report.includes("The run stopped because Candidate retry limit reached"), true);
        assertEqual(report.includes("Not established by the recorded evidence"), true);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: "run analysis redacts credentials from reports and analyzer prompts",
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), "run-analysis-redaction-"));
      const calls: AnalysisCall[] = [];
      const secret = "sk_testcredential1234567890";
      try {
        const path = await writeRunAnalysis({
          enabled: true,
          provider: fakeProvider(calls),
          request: `Use ${secret} for this run`,
          messages: [],
          returned: false,
          error: new Error("Provider stopped"),
          outputDirectory: directory,
        });
        const report = await readFile(path!, "utf8");
        const prompt = JSON.stringify(calls[0]?.messages);
        assertEqual(report.includes(secret), false);
        assertEqual(prompt.includes(secret), false);
        assertEqual(report.includes("[redacted]"), true);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: "artifact write failure is isolated from the original outcome",
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), "run-analysis-write-error-"));
      const calls: AnalysisCall[] = [];
      try {
        const filePath = join(directory, "not-a-directory");
        await writeFile(filePath, "file", "utf8");
        const savedError = console.error;
        console.error = () => {};
        let result: string | undefined;
        try {
          result = await tryWriteRunAnalysis({
            enabled: true,
            provider: fakeProvider(calls),
            request: "Explain the project",
            messages: [],
            returned: true,
            outputDirectory: filePath,
          });
        } finally {
          console.error = savedError;
        }
        assertEqual(result, undefined);
        assertEqual(calls.length, 0);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
];

function toolSteps(): ChatMessage[] {
  return [
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call-1", name: "read_file", arguments: { path: "src/missing.ts" } }],
    },
    {
      role: "tool",
      tool_call_id: "call-1",
      name: "read_file",
      content: "Error: File not found",
    },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call-2", name: "read_file", arguments: { path: "./src/agent.ts" } }],
    },
    {
      role: "tool",
      tool_call_id: "call-2",
      name: "read_file",
      content: "Current implementation",
    },
  ];
}

function fakeProvider(calls: AnalysisCall[]): ChatProvider {
  return {
    complete: async (messages, options) => {
      calls.push({ messages, options });
      return completion(
        "1. Discovery remained incomplete [S1].\n2. The target was unavailable [S1].\n3. Not established by the recorded evidence.\n4. Not established by the recorded evidence.\n5. Not established by the recorded evidence.",
      );
    },
  };
}

function completion(text: string): Completion {
  return { text, toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } };
}
