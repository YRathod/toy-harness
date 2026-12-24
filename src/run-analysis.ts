import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ChatMessage, ChatProvider, RunTelemetry, TokenUsage } from "./types.js";

export interface RunAnalysisOptions {
  enabled: boolean;
  provider: ChatProvider;
  request: string;
  messages: ChatMessage[];
  returned: boolean;
  finalText?: string;
  blockedReason?: string;
  telemetry?: RunTelemetry;
  error?: unknown;
  outputDirectory?: string;
  outputPath?: string;
}

interface ToolStep {
  id: string;
  name: string;
  target: string;
  outcome: "success" | "error";
  error?: string;
}

export function createRunArtifactPaths(outputDirectory = "docs/runs"): {
  logPath: string;
  analysisPath: string;
} {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const stem = `${timestamp}-${randomUUID().slice(0, 8)}`;
  return {
    logPath: join(outputDirectory, `${stem}.log`),
    analysisPath: join(outputDirectory, `${stem}.analysis.md`),
  };
}

export async function writeRunAnalysis(options: RunAnalysisOptions): Promise<string | undefined> {
  if (!options.enabled) return undefined;

  const steps = summarizeSteps(options.messages);
  const blocker = options.blockedReason ?? (options.returned ? undefined : errorMessage(options.error));
  let status = "deterministic";
  let fiveWhys: string | undefined;
  let analysisUsage: TokenUsage | undefined;

  if (blocker) {
    try {
      const completion = await options.provider.complete(
        [
          {
            role: "system",
            content:
              "Analyze a coding-agent run without using tools. Produce exactly five numbered causal why entries for the terminal blocker. Cite supplied S# steps where supported. If the chain cannot continue, write 'Not established by the recorded evidence.' Do not invent facts.",
          },
          {
            role: "user",
            content: analysisPrompt(options.request, blocker, steps),
          },
        ],
        { maxNewTokens: 600, temperature: 0.1 },
      );
      if (completion.toolCalls.length > 0 || completion.text.trim().length === 0) {
        throw new Error("Analysis provider returned an invalid response");
      }
      fiveWhys = completion.text.trim();
      analysisUsage = completion.usage;
      status = "model";
    } catch (error: unknown) {
      status = `deterministic fallback (${errorMessage(error)})`;
      fiveWhys = fallbackFiveWhys(blocker, steps);
    }
  }

  const markdown = renderAnalysis(options, steps, blocker, status, fiveWhys, analysisUsage);
  const directory = options.outputDirectory ?? "docs/runs";
  await mkdir(directory, { recursive: true });
  const path = options.outputPath ?? createRunArtifactPaths(directory).analysisPath;
  await writeFile(path, markdown, "utf8");
  return path;
}

export async function tryWriteRunAnalysis(
  options: RunAnalysisOptions,
): Promise<string | undefined> {
  try {
    return await writeRunAnalysis(options);
  } catch (error: unknown) {
    console.error(`[analysis] ${errorMessage(error)}`);
    return undefined;
  }
}

function summarizeSteps(messages: ChatMessage[]): ToolStep[] {
  const results = new Map(
    messages
      .filter((message) => message.role === "tool" && message.tool_call_id)
      .map((message) => [message.tool_call_id, message.content] as const),
  );
  const steps: ToolStep[] = [];

  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.tool_calls ?? []) {
      const content = results.get(call.id);
      const failed = content === undefined || content.startsWith("Error:");
      steps.push({
        id: `S${steps.length + 1}`,
        name: call.name,
        target: normalizeTarget(call.arguments.path ?? call.arguments.command ?? "."),
        outcome: failed ? "error" : "success",
        ...(failed ? { error: boundedText(content ?? "No tool result recorded", 300) } : {}),
      });
    }
  }
  return steps;
}

function analysisPrompt(request: string, blocker: string, steps: ToolStep[]): string {
  const stepText = steps.length > 0 ? steps.map((step) => `- ${formatStep(step)}`).join("\n") : "No tool steps recorded.";
  return `Original request:\n${boundedText(request, 1_000)}\n\nTerminal blocker:\n${boundedText(blocker, 500)}\n\nSteps:\n${stepText}`;
}

function fallbackFiveWhys(blocker: string, steps: ToolStep[]): string {
  const failure = [...steps].reverse().find((step) => step.outcome === "error");
  return [
    `1. The run stopped because ${boundedText(blocker, 300)} [Outcome].`,
    failure
      ? `2. The directly recorded failure was ${failure.id} ${failure.name}: ${failure.error} [${failure.id}].`
      : "2. No direct tool failure is recorded [Outcome].",
    "3. Not established by the recorded evidence.",
    "4. Not established by the recorded evidence.",
    "5. Not established by the recorded evidence.",
  ].join("\n");
}

function renderAnalysis(
  options: RunAnalysisOptions,
  steps: ToolStep[],
  blocker: string | undefined,
  status: string,
  fiveWhys: string | undefined,
  analysisUsage: TokenUsage | undefined,
): string {
  const successful = steps.filter((step) => step.outcome === "success");
  const failed = steps.filter((step) => step.outcome === "error");
  const outcome = options.returned
    ? blocker
      ? `Returned unresolved: ${boundedText(blocker, 500)}`
      : `Returned normally${options.finalText ? `: ${boundedText(options.finalText, 1_000)}` : "."}`
    : `Threw error: ${errorMessage(options.error)}`;
  const lines = [
    "# Run Analysis",
    "",
    `Status: ${status}`,
    "",
    "## Request and Outcome",
    "",
    boundedText(options.request, 1_000),
    "",
    outcome,
    "",
    ...telemetrySections(steps, options.telemetry, analysisUsage),
    "## Steps Taken",
    "",
    steps.length > 0 ? steps.map((step) => `- ${formatStep(step)}`).join("\n") : "No tool steps recorded.",
    "",
    "## What Worked",
    "",
  ];

  if (successful.length > 0) lines.push(...successful.map((step) => `- ${formatStep(step)}`));
  if (options.returned && !blocker) lines.push("- The run returned normally.");
  if (successful.length === 0 && (!options.returned || blocker)) lines.push("No successful tool steps recorded.");

  lines.push("", "## Failures and Blocker", "");
  if (failed.length > 0) {
    lines.push(...failed.map((step) => `- ${formatStep(step)}: ${step.error}`));
  } else {
    lines.push("No tool failures recorded.");
  }
  lines.push("", `Terminal blocker: ${blocker ? boundedText(blocker, 500) : "none"}`);

  if (fiveWhys) lines.push("", "## 5-Whys", "", fiveWhys);
  return `${lines.join("\n")}\n`;
}

interface UsageStats {
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

interface ToolStats extends UsageStats {
  successes: number;
  errors: number;
}

function telemetrySections(
  steps: ToolStep[],
  telemetry: RunTelemetry | undefined,
  analysisUsage: TokenUsage | undefined,
): string[] {
  const lines = ["## Token Usage", "", "Chat completions only; classifier calls are excluded.", ""];
  const turns = telemetry?.modelTurns ?? [];
  if (turns.length === 0 && !analysisUsage) {
    lines.push("No model usage recorded.", "");
  } else {
    const stages = new Map<string, UsageStats>();
    for (const turn of turns) {
      const stats = usageStats(stages, turn.phase);
      stats.calls += 1;
      stats.inputTokens += turn.inputTokens;
      stats.outputTokens += turn.outputTokens;
    }
    if (analysisUsage) {
      stages.set("analysis", {
        calls: 1,
        inputTokens: analysisUsage.inputTokens,
        outputTokens: analysisUsage.outputTokens,
      });
    }

    lines.push("| Stage | Model calls | Input | Output | Total |", "| --- | ---: | ---: | ---: | ---: |");
    const total = { calls: 0, inputTokens: 0, outputTokens: 0 };
    for (const [stage, stats] of stages) {
      lines.push(tokenRow(stage, stats));
      total.calls += stats.calls;
      total.inputTokens += stats.inputTokens;
      total.outputTokens += stats.outputTokens;
    }
    lines.push(tokenRow("Total", total), "");
  }

  lines.push("## Tool Stats", "");
  const tools = new Map<string, ToolStats>();
  for (const step of steps) {
    const stats = tools.get(step.name) ?? {
      calls: 0,
      successes: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    stats.calls += 1;
    if (step.outcome === "success") stats.successes += 1;
    else stats.errors += 1;
    tools.set(step.name, stats);
  }
  for (const turn of turns) {
    const share = turn.toolCalls.length;
    for (const name of turn.toolCalls) {
      const stats = tools.get(name) ?? {
        calls: 0,
        successes: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      stats.inputTokens += turn.inputTokens / share;
      stats.outputTokens += turn.outputTokens / share;
      tools.set(name, stats);
    }
  }

  if (tools.size === 0) {
    lines.push("No tool calls recorded.", "");
    return lines;
  }

  lines.push(
    "| Tool | Calls | Success | Errors | Input tokens* | Output tokens* |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const [name, stats] of tools) {
    lines.push(
      `| ${name} | ${stats.calls} | ${stats.successes} | ${stats.errors} | ${formatTokens(stats.inputTokens)} | ${formatTokens(stats.outputTokens)} |`,
    );
  }
  lines.push("", "* Model tokens from the turn that requested the tool; batched calls share turn tokens evenly.", "");
  return lines;
}

function usageStats(stages: Map<string, UsageStats>, stage: string): UsageStats {
  const stats = stages.get(stage) ?? { calls: 0, inputTokens: 0, outputTokens: 0 };
  stages.set(stage, stats);
  return stats;
}

function tokenRow(stage: string, stats: UsageStats): string {
  return `| ${stage} | ${stats.calls} | ${formatTokens(stats.inputTokens)} | ${formatTokens(stats.outputTokens)} | ${formatTokens(stats.inputTokens + stats.outputTokens)} |`;
}

function formatTokens(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatStep(step: ToolStep): string {
  return `${step.id} \`${step.name}\` \`${step.target}\` — ${step.outcome}`;
}

function normalizeTarget(value: unknown): string {
  return String(value).replace(/\\/g, "/").replace(/^\.\//, "");
}

function boundedText(value: string, limit: number): string {
  const redacted = value.replace(/sk_[A-Za-z0-9_-]{12,}/g, "[redacted]");
  return redacted.length <= limit ? redacted : `${redacted.slice(0, limit)}…`;
}

function errorMessage(error: unknown): string {
  return boundedText(error instanceof Error ? error.message : String(error), 500);
}
