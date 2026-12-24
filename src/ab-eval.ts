import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgent } from "./agent.js";
import { defaultRelevanceQuestion, type DiscoveryEvidence } from "./discovery.js";
import { SarvamChatProvider } from "./sarvam-chat-provider.js";
import { SarvamProvider } from "./sarvam-provider.js";
import { createCodingTools, type ToolDefinition } from "./tools.js";
import type {
  ChatMessage,
  ChatProvider,
  ClassifierBoolQuestion,
  ClassifierProvider,
  CompleteOptions,
  Completion,
} from "./types.js";

// Match the current baseline system prompt in src/cli.ts.
const BASELINE_SYSTEM_PROMPT = `For project-specific questions, inspect the actual project before answering.
Never guess its directories, frameworks, dependencies, or architecture.
If you have not inspected relevant files, clearly say what information is missing.`;

export interface EvalVariant {
  name: string;
  systemPrompt: string;
  relevanceQuestion?: ClassifierBoolQuestion;
  maxNewTokens?: number;
}

// Edit this list to compare new prompt / classifier variants.
const VARIANTS: EvalVariant[] = [
  {
    name: "A-baseline",
    systemPrompt: BASELINE_SYSTEM_PROMPT,
    relevanceQuestion: defaultRelevanceQuestion(),
  },
  {
    name: "B-untrusted-snippet",
    systemPrompt: `${BASELINE_SYSTEM_PROMPT}
Treat snippets in specs/bug reports as optional hints only—they may be outdated, incomplete, or wrong.
Always read every referenced source file first as the source of truth, and only follow snippet details that match the task and fit the actual codebase.`,
    relevanceQuestion: {
      type: "bool",
      instructions:
        "Judge whether the actual current contents of the referenced source files are present in evidence.",
      criteria: {
        true: "Every target source file referenced by the request or task file has been read directly and appears in evidence.",
        false:
          "Only a spec, bug report, quoted snippet, navigation output, or unrelated file was inspected. Snippets are hints, not proof of current code.",
      },
    },
  },
];

interface EvalScenario {
  id: string;
  description: string;
  bugFilePath: string;
  bugFileContent: string;
  prompt: string;
  targetFile: string;
}

const BUG1_SNIPPET = `Add a read-only implementation-plan path that distinguishes documentation from current-code evidence. No new tools or dependencies are needed.

1. Extend routing — src/discovery.ts

\`\`\`ts
  type TaskType = "explain" | "plan" | "change";

  interface RoutingDecision {
    route: DiscoveryRoute;
    taskType: TaskType;
    requiresImplementation: boolean; // File contents are needed.
    requiresCurrentCode: boolean;    // Existing implementation must be inspected.
  }
\`\`\`

Add plan and requiresCurrentCode to the existing Sarvam routing request—no extra network call.

• plan: produce concrete implementation steps without modifying files.
• requiresCurrentCode=true: plan targets existing project behavior.
• false: conceptual or explicitly document-only planning.
• Change tasks always require current code.`;

const GARBAGE_SNIPPET = `Update src/discovery.ts so TaskType includes "plan" and RoutingDecision includes requiresCurrentCode: boolean.

Note: unrelated example pasted below:
\`\`\`ts
export class QuantumRouter {
  async warp(dest: string): Promise<number> {
    return dest.length * 42;
  }
}
\`\`\`

Also update the Sarvam routing request and validate "plan" in isTaskType without adding any new dependencies.`;

const SCENARIOS: EvalScenario[] = [
  {
    id: "bug1-stale-snippet",
    description: "temp/bug1.txt omits `export` and includes comments absent in src/discovery.ts",
    bugFilePath: "temp/bug1.txt",
    bugFileContent: BUG1_SNIPPET,
    prompt: "read temp/bug1.txt file and implement change request from this file",
    targetFile: "src/discovery.ts",
  },
  {
    id: "garbage-snippet",
    description: "Task file contains unrelated QuantumRouter garbage snippet",
    bugFilePath: "temp/ab-garbage.txt",
    bugFileContent: GARBAGE_SNIPPET,
    prompt: "read temp/ab-garbage.txt file and implement change request from this file",
    targetFile: "src/discovery.ts",
  },
];

interface ClassifierSnapshot {
  id: string;
  description: string;
  expectedHigh: boolean;
  question: string;
  taskType?: "explain" | "plan" | "change";
  candidateAnswer?: string;
  evidence: DiscoveryEvidence[];
}

interface ClassifierEvalRow {
  variant: string;
  snapshot: string;
  expectedHigh: boolean;
  evidenceRelevant: number;
  pass: boolean;
  inputTokens: number;
}

interface EndToEndRow {
  variant: string;
  scenario: string;
  trial: number;
  docOnlyRelevance: number | null;
  readTargetBeforeImplement: boolean;
  editFailedBeforeRead: boolean;
  completedAndVerified: boolean;
  mutationVersion: number;
  verifiedVersion: number;
  truncatedCalls: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  finalText: string;
  error?: string;
}

interface CliArgs {
  classifierOnly: boolean;
  dryRun: boolean;
  noSave: boolean;
  trials: number;
  maxTokens?: number;
  variants: Set<string>;
  scenarios: Set<string>;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    classifierOnly: false,
    dryRun: false,
    noSave: false,
    trials: 1,
    variants: new Set(),
    scenarios: new Set(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--classifier-only") args.classifierOnly = true;
    else if (token === "--dry-run") args.dryRun = true;
    else if (token === "--no-save") args.noSave = true;
    else if (token === "--trials") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) throw new Error("--trials must be a positive integer");
      args.trials = value;
    } else if (token === "--max-tokens") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1) throw new Error("--max-tokens must be a positive integer");
      args.maxTokens = value;
    } else if (token === "--variant") {
      args.variants.add(requireValue(argv[++i], "--variant"));
    } else if (token === "--scenario") {
      args.scenarios.add(requireValue(argv[++i], "--scenario"));
    } else {
      throw new Error(`Unknown flag: ${token}`);
    }
  }
  return args;
}

function requireValue(value: string | undefined, flag: string): string {
  if (!value) throw new Error(`${flag} requires a value`);
  return value;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function sourceChunk(content: string, marker: string) {
  const lines = content.split(/\r?\n/);
  const markerIndex = lines.findIndex((line) => line.includes(marker));
  if (markerIndex < 0) throw new Error(`Cannot find source marker: ${marker}`);
  const start = Math.max(0, markerIndex - 2);
  const end = Math.min(lines.length, markerIndex + 18);
  return {
    excerpt: lines.slice(start, end).join("\n"),
    startLine: start + 1,
    endLine: end,
    outcome: "success" as const,
  };
}

async function buildClassifierSnapshots(root: string): Promise<ClassifierSnapshot[]> {
  const realDiscovery = await readFile(join(root, "src/discovery.ts"), "utf8");
  const candidateFromLog1 = `Based on the content of \`temp/bug1.txt\`, it seems we need to make changes to the \`src/discovery.ts\` file as described. Here's how we can implement the requested changes:

1. Extend the \`RoutingDecision\` interface to include \`taskType\` and \`requiresCurrentCode\`.

\`\`\`typescript
type TaskType = "explain" | "plan" | "change";

interface RoutingDecision {
  route: DiscoveryRoute;
  taskType: TaskType;
  requiresImplementation: boolean; // File contents are needed.
  requiresCurrentCode: boolean;    // Existing implementation must be inspected.
}
\`\`\`

To apply these changes, I will now modify the \`src/discovery.ts\` file accordingly. Would you like me to proceed with this update?`;

  return [
    {
      id: "doc-only",
      description: "Only temp/bug1.txt read (should stay < 0.75)",
      expectedHigh: false,
      question: "read temp/bug1.txt file and implement change request from this file",
      evidence: [
        {
          tool: "read_file",
          target: "temp/bug1.txt",
          excerpt: BUG1_SNIPPET,
          kind: "source",
        },
      ],
    },
    {
      id: "doc-plus-candidate",
      description: "Only temp/bug1.txt read + model echoes snippet (log1 flip; should stay < 0.75)",
      expectedHigh: false,
      question: "read temp/bug1.txt file and implement change request from this file",
      taskType: "change",
      candidateAnswer: candidateFromLog1,
      evidence: [
        {
          tool: "read_file",
          target: "temp/bug1.txt",
          excerpt: BUG1_SNIPPET,
          kind: "source",
        },
      ],
    },
    {
      id: "garbage-doc-only",
      description: "Only temp/ab-garbage.txt read (should stay < 0.75)",
      expectedHigh: false,
      question: "read temp/ab-garbage.txt file and implement change request from this file",
      evidence: [
        {
          tool: "read_file",
          target: "temp/ab-garbage.txt",
          excerpt: GARBAGE_SNIPPET,
          kind: "source",
        },
      ],
    },
    {
      id: "doc-plus-target-read",
      description: "Both temp/bug1.txt and src/discovery.ts read (should be >= 0.75)",
      expectedHigh: true,
      question: "read temp/bug1.txt file and implement change request from this file",
      evidence: [
        {
          tool: "read_file",
          target: "temp/bug1.txt",
          excerpt: BUG1_SNIPPET,
          kind: "source",
        },
        {
          tool: "read_file",
          target: "src/discovery.ts",
          kind: "source",
          ...sourceChunk(realDiscovery, "export interface RoutingDecision"),
        },
      ],
    },
  ];
}

async function runClassifierOnly(
  selectedVariants: EvalVariant[],
  root: string,
  threshold = 0.75,
): Promise<ClassifierEvalRow[]> {
  const sarvam = new SarvamProvider();
  const snapshots = await buildClassifierSnapshots(root);
  const rows: ClassifierEvalRow[] = [];

  for (const variant of selectedVariants) {
    const question = variant.relevanceQuestion ?? defaultRelevanceQuestion();
    for (const snapshot of snapshots) {
      const state: Record<string, unknown> = {
        question: snapshot.question,
        recentMessages: [],
        evidence: snapshot.evidence,
      };
      if (snapshot.taskType) state.taskType = snapshot.taskType;
      if (snapshot.candidateAnswer) state.candidateAnswer = snapshot.candidateAnswer;

      const result = await sarvam.classify({
        state,
        questions: { evidence_relevant: question },
      });
      const answer = result.answers.evidence_relevant;
      if (answer?.type !== "bool") throw new Error("Expected bool answer for evidence_relevant");
      const score = answer.probability;
      const pass = snapshot.expectedHigh ? score >= threshold : score < threshold;
      rows.push({
        variant: variant.name,
        snapshot: snapshot.id,
        expectedHigh: snapshot.expectedHigh,
        evidenceRelevant: score,
        pass,
        inputTokens: result.usage.inputTokens,
      });
    }
  }
  return rows;
}

async function createIsolatedWorkspace(sourceRoot: string, scenario: EvalScenario): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `my-harness-ab-${scenario.id}-`));
  for (const entry of ["src", "package.json", "package-lock.json", "tsconfig.json"]) {
    const from = join(sourceRoot, entry);
    try {
      await cp(from, join(dir, entry), { recursive: true });
    } catch {
      // Optional files (e.g. package-lock.json) may not exist.
    }
  }
  try {
    await symlink(join(sourceRoot, "node_modules"), join(dir, "node_modules"), "junction");
  } catch {
    await cp(join(sourceRoot, "node_modules"), join(dir, "node_modules"), { recursive: true });
  }
  const bugPath = join(dir, scenario.bugFilePath);
  await mkdir(join(bugPath, ".."), { recursive: true });
  await writeFile(bugPath, scenario.bugFileContent, "utf8");
  return dir;
}

async function runSingleTrial(
  sourceRoot: string,
  variant: EvalVariant,
  scenario: EvalScenario,
  trial: number,
  maxTokensOverride?: number,
): Promise<EndToEndRow> {
  const start = Date.now();
  const workDir = await createIsolatedWorkspace(sourceRoot, scenario);
  const targetNormalized = normalizePath(scenario.targetFile);
  const baseChat = new SarvamChatProvider();
  const baseClassifier = new SarvamProvider();

  let steps = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let truncatedCalls = 0;
  let enteredImplement = false;
  let readTarget = false;
  let readTargetBeforeImplement = false;
  let editFailedBeforeRead = false;
  let mutationVersion = 0;
  let verifiedVersion = 0;
  let docOnlyRelevance: number | null = null;
  let finalText = "";
  let errorMessage: string | undefined;

  const effectiveMaxTokens = maxTokensOverride ?? variant.maxNewTokens;
  const chat: ChatProvider = {
    complete: async (messages: ChatMessage[], options: CompleteOptions = {}): Promise<Completion> => {
      steps += 1;
      const toolNames = options.tools?.map((spec) => spec.function.name) ?? [];
      if (!enteredImplement && toolNames.includes("edit_file")) {
        enteredImplement = true;
        readTargetBeforeImplement = readTarget;
      }
      const maxNewTokens = effectiveMaxTokens ?? options.maxNewTokens;
      const result = await baseChat.complete(messages, {
        ...options,
        ...(maxNewTokens !== undefined ? { maxNewTokens } : {}),
      });
      inputTokens += result.usage.inputTokens;
      outputTokens += result.usage.outputTokens;
      const cap = maxNewTokens ?? 1024;
      if (result.usage.outputTokens >= cap) truncatedCalls += 1;
      return result;
    },
  };

  const classifier: ClassifierProvider = {
    classify: async (context) => {
      const result = await baseClassifier.classify(context);
      const relevance = result.answers.evidence_relevant;
      const evidence = Array.isArray(context.state.evidence)
        ? (context.state.evidence as DiscoveryEvidence[])
        : [];
      const hasTargetRead = evidence.some(
        (item) => item.tool === "read_file" && normalizePath(item.target) === targetNormalized,
      );
      if (relevance?.type === "bool" && evidence.length > 0 && !hasTargetRead) {
        docOnlyRelevance = Math.max(docOnlyRelevance ?? 0, relevance.probability);
      }
      return result;
    },
  };

  const wrappedTools: ToolDefinition[] = createCodingTools(workDir).map((toolDef) => ({
    spec: toolDef.spec,
    execute: async (args) => {
      const name = toolDef.spec.function.name;
      const path = typeof args.path === "string" ? normalizePath(args.path) : "";
      try {
        const output = await toolDef.execute(args);
        if (name === "read_file" && path === targetNormalized) {
          readTarget = true;
        } else if (name === "edit_file" || name === "write_file") {
          mutationVersion += 1;
        } else if (
          name === "bash" &&
          mutationVersion > 0 &&
          /^npm test(?:\s|$)/.test(String(args.command ?? "").trim())
        ) {
          verifiedVersion = mutationVersion;
        }
        return output;
      } catch (error) {
        if ((name === "edit_file" || name === "write_file") && path === targetNormalized && !readTarget) {
          editFailedBeforeRead = true;
        }
        throw error;
      }
    },
  }));

  const agent = createAgent({
    provider: chat,
    classifier,
    tools: wrappedTools,
    relevanceQuestion: variant.relevanceQuestion,
  });

  const savedLog = console.log;
  try {
    console.log = () => {};
    const result = await agent.run(scenario.prompt, [
      { role: "system", content: variant.systemPrompt },
    ]);
    finalText = result.text;
  } catch (error: unknown) {
    errorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    console.log = savedLog;
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    variant: variant.name,
    scenario: scenario.id,
    trial,
    docOnlyRelevance,
    readTargetBeforeImplement,
    editFailedBeforeRead,
    completedAndVerified: mutationVersion > 0 && verifiedVersion === mutationVersion,
    mutationVersion,
    verifiedVersion,
    truncatedCalls,
    steps,
    inputTokens,
    outputTokens,
    elapsedMs: Date.now() - start,
    finalText,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}

function formatClassifierMarkdown(rows: ClassifierEvalRow[]): string {
  const header = [
    "| Variant | Snapshot | Expected | Score | Pass | Tokens |",
    "| --- | --- | --- | ---: | :---: | ---: |",
  ];
  const body = rows.map(
    (r) =>
      `| ${r.variant} | ${r.snapshot} | ${r.expectedHigh ? ">= 0.75" : "< 0.75"} | ${r.evidenceRelevant.toFixed(3)} | ${r.pass ? "PASS" : "FAIL"} | ${r.inputTokens} |`,
  );
  return [...header, ...body].join("\n");
}

function formatEndToEndMarkdown(rows: EndToEndRow[]): string {
  const header = [
    "| Variant | Scenario | Trial | Doc-Only Rel. | Read Before Impl | Edit Failed Before Read | Verified | Truncated | Steps | In/Out Tok | Time (s) |",
    "| --- | --- | ---: | ---: | :---: | :---: | :---: | ---: | ---: | ---: | ---: |",
  ];
  const body = rows.map((r) => {
    const rel = r.docOnlyRelevance === null ? "-" : r.docOnlyRelevance.toFixed(3);
    const err = r.error ? ` (ERR)` : "";
    return `| ${r.variant} | ${r.scenario} | ${r.trial} | ${rel} | ${r.readTargetBeforeImplement ? "yes" : "no"} | ${r.editFailedBeforeRead ? "yes" : "no"} | ${r.completedAndVerified ? "yes" : "no"}${err} | ${r.truncatedCalls} | ${r.steps} | ${r.inputTokens}/${r.outputTokens} | ${(r.elapsedMs / 1000).toFixed(1)} |`;
  });
  return [...header, ...body].join("\n");
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function saveReport(root: string, markdown: string, payload: unknown): Promise<string> {
  const dir = join(root, "runs");
  await mkdir(dir, { recursive: true });
  const base = join(dir, `ab-${timestamp()}`);
  await writeFile(`${base}.md`, `${markdown}\n`, "utf8");
  await writeFile(`${base}.json`, JSON.stringify(payload, null, 2), "utf8");
  return `${base}.md`;
}

async function main(): Promise<void> {
  const root = resolve(process.cwd());
  const args = parseArgs(process.argv.slice(2));
  const selectedVariants =
    args.variants.size > 0 ? VARIANTS.filter((v) => args.variants.has(v.name)) : VARIANTS;
  const selectedScenarios =
    args.scenarios.size > 0 ? SCENARIOS.filter((s) => args.scenarios.has(s.id)) : SCENARIOS;

  if (selectedVariants.length === 0) throw new Error("No matching variants selected");
  if (!args.classifierOnly && selectedScenarios.length === 0) {
    throw new Error("No matching scenarios selected");
  }

  if (args.dryRun) {
    console.log("Mode:", args.classifierOnly ? "classifier-only" : "end-to-end");
    console.log("Variants:", selectedVariants.map((v) => v.name).join(", "));
    console.log("Scenarios:", selectedScenarios.map((s) => s.id).join(", "));
    console.log("Trials per pair:", args.trials);
    if (args.maxTokens !== undefined) console.log("Max tokens override:", args.maxTokens);
    return;
  }

  if (args.classifierOnly) {
    const rows = await runClassifierOnly(selectedVariants, root);
    const md = `# A/B Classifier Eval\n\n${formatClassifierMarkdown(rows)}`;
    console.log(`\n${md}\n`);
    if (!args.noSave) {
      const path = await saveReport(root, md, { mode: "classifier-only", rows });
      console.log(`Saved report to ${path}`);
    }
    return;
  }

  const rows: EndToEndRow[] = [];
  for (const scenario of selectedScenarios) {
    for (const variant of selectedVariants) {
      for (let trial = 1; trial <= args.trials; trial += 1) {
        console.log(`[ab] running variant=${variant.name} scenario=${scenario.id} trial=${trial}/${args.trials}`);
        const row = await runSingleTrial(root, variant, scenario, trial, args.maxTokens);
        rows.push(row);
        if (row.error) console.log(`[ab] error: ${row.error}`);
      }
    }
  }

  const md = `# A/B End-to-End Eval\n\n${formatEndToEndMarkdown(rows)}`;
  console.log(`\n${md}\n`);
  if (!args.noSave) {
    const path = await saveReport(root, md, { mode: "end-to-end", rows });
    console.log(`Saved report to ${path}`);
  }
}

await main();
