import { posix } from "node:path";
import {
  DiscoveryGate,
  EVIDENCE_CHUNK_LIMIT,
  type DiscoveryAssessment,
  type DiscoveryEvidence,
  type TaskType,
} from "./discovery.js";
import type { ToolDefinition } from "./tools.js";
import type {
  ChatMessage,
  ChatProvider,
  ClassifierBoolQuestion,
  ClassifierProvider,
  Completion,
  ToolCall,
} from "./types.js";

interface AgentOptions {
  provider: ChatProvider;
  classifier: ClassifierProvider;
  tools: ToolDefinition[];
  maxDiscoveryAttempts?: number;
  maxDiscoverySteps?: number;
  relevanceQuestion?: ClassifierBoolQuestion;
}

export interface AgentResult {
  text: string;
  messages: ChatMessage[];
}

type Phase = "discover" | "implement";
const DISCOVERY_TOOLS = new Set(["list_files", "search_files", "read_file"]);

export function createAgent({
  provider,
  classifier,
  tools,
  maxDiscoveryAttempts = 2,
  maxDiscoverySteps = 6,
  relevanceQuestion,
}: AgentOptions) {
  const registry = new Map(tools.map((definition) => [definition.spec.function.name, definition]));
  const discovery = new DiscoveryGate(classifier, undefined, undefined, relevanceQuestion);

  async function run(input: string, history: ChatMessage[]): Promise<AgentResult> {
    const messages: ChatMessage[] = [...history, { role: "user", content: input }];
    const evidence: DiscoveryEvidence[] = [];
    const attemptedCalls = new Set<string>();
    const requiredTargets = new Set(extractImplementationTargets(input));
    const routing = await discovery.route(input, history);

    if (routing.route === "unclear") {
      return clarify(
        messages,
        "The request is ambiguous. Ask one concise question that resolves the missing user intent.",
        maxDiscoveryAttempts,
      );
    }

    let phase: Phase = "discover";
    let discoverySteps = 0;
    let candidateAttempts = 0;
    let mutationVersion = 0;
    let verifiedVersion = 0;

    while (true) {
      const completion = await complete(messages, phase);

      if (completion.malformed) {
        messages.push({ role: "assistant", content: completion.malformed.rawText });
        if (candidateAttempts >= maxDiscoveryAttempts) {
          return unresolved(messages, "Malformed-output correction limit reached", taskState());
        }
        candidateAttempts += 1;
        console.log(
          `[discovery] status=malformed_tool_call attempt=${candidateAttempts} error=${completion.malformed.message}`,
        );
        messages.push({
          role: "system",
          content: "The previous output contained a malformed tool call. Return either plain text or complete <tool_call>JSON</tool_call> blocks. Do not emit partial calls.",
        });
        continue;
      }

      appendAssistant(messages, completion);

      // Exit rules for responses without tool calls:
      // - General requests return immediately.
      // - Relevant evidence with unresolved user intent enters the clarification exit path.
      // - Accepted explanations return immediately.
      // - Accepted changes return only from implement with a mutation and current verification.
      // - Discovery-step and candidate-retry limits return unresolved.
      if (completion.toolCalls.length === 0) {
        if (routing.route === "general") return { text: completion.text, messages };

        const hasSourceEvidence = evidence.some((item) => item.kind === "source");
        const canAssess =
          evidence.length > 0 && (!routing.requiresImplementation || hasSourceEvidence);
        let assessment: DiscoveryAssessment | undefined;

        if (canAssess) {
          assessment = await discovery.assess(
            input,
            completion.text,
            evidence,
            history,
            routing.taskType,
            requiredTargets,
          );
          if (discovery.needsClarification(assessment)) {
            console.log("[discovery] status=clarify");
            return clarify(
              messages,
              "The collected evidence cannot resolve the user's intent. Ask one concise clarifying question.",
              maxDiscoveryAttempts,
            );
          }

          if (await maybeEnterImplement()) {
            phase = "implement";
            continue;
          }

          if (discovery.accepts(assessment)) {
            if (routing.taskType === "explain") {
              console.log("[discovery] status=answer");
              return { text: completion.text, messages };
            }
            if (phase === "implement" && mutationVersion > 0 && verifiedVersion === mutationVersion) {
              console.log(
                `[discovery] status=answer mutationVersion=${mutationVersion} verifiedVersion=${verifiedVersion}`,
              );
              return { text: completion.text, messages };
            }
            console.log(
              `[discovery] status=implement_more mutationVersion=${mutationVersion} verifiedVersion=${verifiedVersion}`,
            );
          }
        } else {
          console.log("[discovery] status=inspect_more reason=relevant-source-evidence-missing");
        }

        if (phase === "discover" && discoverySteps >= maxDiscoverySteps) {
          return unresolved(messages, "Discovery step limit reached", taskState());
        }
        if (candidateAttempts >= maxDiscoveryAttempts) {
          return unresolved(messages, "Candidate retry limit reached", taskState());
        }

        candidateAttempts += 1;
        console.log(
          `[discovery] status=${phase === "implement" ? "implement_more" : "inspect_more"} attempt=${candidateAttempts}`,
        );
        const unreadTargets =
          routing.taskType === "change" && phase === "discover"
            ? unreadRequiredTargets(evidence, requiredTargets)
            : [];
        messages.push({
          role: "system",
          content:
            phase === "implement"
              ? `The change is not complete. Mutation version: ${mutationVersion}; verified version: ${verifiedVersion}. Complete the requested edit and run npm test after the final mutation. Do not claim success without that evidence.`
              : unreadTargets.length > 0
                ? targetInspectionInstruction(unreadTargets)
                : "The previous answer is not ready. Resolve project terms with content search, read the relevant implementation, and do not ask for paths that can be discovered in the project.",
        });
        continue;
      }

      let addedSourceEvidence = false;
      let discoveryLimitRejected = false;

      for (const call of completion.toolCalls) {
        console.log(`\n[harness → ${call.name}]\n${JSON.stringify(call.arguments, null, 2)}`);
        let result: string;
        let succeeded = false;
        let executed = false;
        const callKey = discoveryCallKey(call);

        if (phase === "discover") {
          discoverySteps += 1;
          console.log(`[discovery] step=${discoverySteps}/${maxDiscoverySteps}`);
        }

        try {
          if (phase === "discover" && discoverySteps > maxDiscoverySteps) {
            discoveryLimitRejected = true;
            throw new Error("Discovery step limit reached");
          }
          if (phase === "discover" && !DISCOVERY_TOOLS.has(call.name)) {
            throw new Error(`Tool ${call.name} is unavailable during discover phase`);
          }
          if (phase === "discover" && attemptedCalls.has(callKey)) {
            throw new Error("Duplicate discovery call rejected");
          }
          if (phase === "discover") attemptedCalls.add(callKey);

          const definition = registry.get(call.name);
          if (!definition) throw new Error(`Unknown tool: ${call.name}`);
          executed = true;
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

        if (!succeeded) {
          if (executed && call.name === "bash") {
            evidence.push(createEvidence(call, result, "error", mutationVersion, "execution"));
            console.log("[discovery] evidence=execution outcome=error");
          }
          continue;
        }

        const kind = evidenceKind(call, mutationVersion);
        if (kind === "mutation") mutationVersion += 1;
        if (kind === "verification") verifiedVersion = mutationVersion;
        evidence.push(createEvidence(call, result, "success", mutationVersion, kind));
        if (call.name === "read_file" && isSpecificationFile(String(call.arguments.path))) {
          const previousTargetCount = requiredTargets.size;
          for (const target of extractImplementationTargets(result)) requiredTargets.add(target);
          if (requiredTargets.size > previousTargetCount) {
            console.log(`[discovery] requiredTargets=${[...requiredTargets].join(",")}`);
          }
        }
        candidateAttempts = 0;
        if (kind === "source") addedSourceEvidence = true;
        if (kind === "mutation" || kind === "verification") {
          console.log(
            `[discovery] evidence=${kind} mutationVersion=${mutationVersion} verifiedVersion=${verifiedVersion}`,
          );
        }
      }

      if (addedSourceEvidence && routing.taskType === "change" && phase === "discover") {
        const enteredImplement = await maybeEnterImplement();
        if (enteredImplement) {
          phase = "implement";
        } else {
          const unreadTargets = unreadRequiredTargets(evidence, requiredTargets);
          if (unreadTargets.length > 0) {
            messages.push({ role: "system", content: targetInspectionInstruction(unreadTargets) });
          }
        }
      }

      if (discoveryLimitRejected) {
        return unresolved(messages, "Discovery step limit reached", taskState());
      }
    }

    async function maybeEnterImplement(): Promise<boolean> {
      if (routing.taskType !== "change" || phase !== "discover") return false;

      const evidenceRelevant = await discovery.assessEvidence(
        input,
        evidence,
        history,
        requiredTargets,
      );
      if (
        !hasRequiredTargetReads(evidence, [...requiredTargets]) ||
        !discovery.isRelevant(evidenceRelevant)
      ) {
        return false;
      }

      candidateAttempts = 0;
      logPhaseTransition("implement", evidenceRelevant);
      messages.push({ role: "system", content: implementationInstruction() });
      return true;
    }

    function taskState() {
      return {
        taskType: routing.taskType,
        mutationVersion,
        verifiedVersion,
        evidence,
      };
    }
  }

  async function complete(messages: ChatMessage[], phase: Phase | "none"): Promise<Completion> {
    const availableTools =
      phase === "none"
        ? undefined
        : tools
            .filter(
              (definition) =>
                phase === "implement" || DISCOVERY_TOOLS.has(definition.spec.function.name),
            )
            .map((definition) => definition.spec);
    console.log(
      `\n[harness → model] phase=${phase} tools=${availableTools?.map((spec) => spec.function.name).join(",") ?? "none"}\n${JSON.stringify(messages, null, 2)}`,
    );
    const completion = await provider.complete(
      messages,
      availableTools ? { tools: availableTools } : {},
    );
    console.log(`\n[model → harness]\n${JSON.stringify(completion, null, 2)}`);
    return completion;
  }

  async function clarify(
    messages: ChatMessage[],
    instruction: string,
    maxAttempts: number,
  ): Promise<AgentResult> {
    messages.push({ role: "system", content: instruction });

    for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
      const completion = await complete(messages, "none");
      if (completion.malformed) {
        messages.push({ role: "assistant", content: completion.malformed.rawText });
        messages.push({
          role: "system",
          content: "Return one plain-text clarifying question without tool-call markup.",
        });
        continue;
      }
      if (completion.toolCalls.length > 0) {
        appendAssistant(messages, completion);
        messages.push({
          role: "system",
          content: "Return one plain-text clarifying question without requesting a tool.",
        });
        continue;
      }
      appendAssistant(messages, completion);
      return { text: completion.text, messages };
    }

    const text = "Could you clarify the exact project component or intended task?";
    messages.push({ role: "assistant", content: text });
    return { text, messages };
  }

  return { run };
}

const SOURCE_PATH_PATTERN =
  /\b(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs|py|rb|go|rs|java|kt|kts|cs|cpp|cc|cxx|c|h|hpp|php|swift|scala|vue|svelte)\b/gi;

function hasRequiredTargetReads(
  evidence: DiscoveryEvidence[],
  requiredTargets: string[],
): boolean {
  return requiredTargets.every((target) =>
    evidence.some(
      (item) =>
        item.tool === "read_file" && normalizePath(item.target) === normalizePath(target),
    ),
  );
}

function unreadRequiredTargets(
  evidence: DiscoveryEvidence[],
  requiredTargets: Iterable<string>,
): string[] {
  const readTargets = new Set(
    evidence
      .filter((item) => item.tool === "read_file")
      .map((item) => normalizePath(item.target)),
  );
  return [...requiredTargets].filter((target) => !readTargets.has(normalizePath(target)));
}

function extractImplementationTargets(text: string): string[] {
  const targets = new Set<string>();
  for (const match of text.matchAll(SOURCE_PATH_PATTERN)) {
    const index = match.index ?? 0;
    const prefix = text.slice(Math.max(0, index - 48), index);
    if (/\b(?:add|create)(?:\s+[A-Za-z-]+){0,3}\s*$/i.test(prefix)) continue;
    targets.add(normalizePath(match[0]));
  }
  return [...targets];
}

function isSpecificationFile(path: string): boolean {
  return /\.(?:md|markdown|mdx|rst|txt)$/i.test(path);
}

function normalizePath(path: string): string {
  return posix.normalize(path.replace(/\\/g, "/")).replace(/^\.\//, "");
}

function targetInspectionInstruction(targets: string[]): string {
  return `Discovery is incomplete. Successfully read these required implementation targets before making changes: ${targets.join(", ")}.`;
}

const EVIDENCE_TRUNCATION_NOTICE = "... Truncated: evidence excerpt limit reached ...";

function createEvidence(
  call: ToolCall,
  result: string,
  outcome: "success" | "error",
  mutationVersion: number,
  kind = evidenceKind(call, mutationVersion),
): DiscoveryEvidence {
  const target =
    typeof call.arguments.path === "string"
      ? normalizePath(call.arguments.path)
      : String(call.arguments.command ?? ".");
  const excerpt = evidenceExcerpt(result, kind);
  const evidence: DiscoveryEvidence = { tool: call.name, target, excerpt, kind, outcome };

  if (call.name === "read_file") {
    const range = readEvidenceRange(call, excerpt);
    if (range) {
      evidence.startLine = range.startLine;
      evidence.endLine = range.endLine;
    }
  }
  return evidence;
}

function evidenceExcerpt(result: string, kind: DiscoveryEvidence["kind"]): string {
  if (result.length <= EVIDENCE_CHUNK_LIMIT) return result;
  if (kind === "verification" || kind === "execution") {
    return `${EVIDENCE_TRUNCATION_NOTICE}\n${result.slice(
      -(EVIDENCE_CHUNK_LIMIT - EVIDENCE_TRUNCATION_NOTICE.length - 1),
    )}`;
  }

  const prefix = result.slice(
    0,
    EVIDENCE_CHUNK_LIMIT - EVIDENCE_TRUNCATION_NOTICE.length - 1,
  );
  const lastNewline = prefix.lastIndexOf("\n");
  return `${lastNewline >= 0 ? prefix.slice(0, lastNewline) : prefix}\n${EVIDENCE_TRUNCATION_NOTICE}`;
}

function readEvidenceRange(
  call: ToolCall,
  excerpt: string,
): { startLine: number; endLine: number } | undefined {
  const numberedLines = [...excerpt.matchAll(/(?:^|\n)(\d+): /g)];
  if (numberedLines.length > 0) {
    return {
      startLine: Number(numberedLines[0][1]),
      endLine: Number(numberedLines.at(-1)?.[1]),
    };
  }

  const startLine =
    typeof call.arguments.startLine === "number" ? call.arguments.startLine : 1;
  const lines = excerpt.split(/\r?\n/);
  while (
    lines.length > 0 &&
    (lines.at(-1) === "" || lines.at(-1) === EVIDENCE_TRUNCATION_NOTICE)
  ) {
    lines.pop();
  }
  if (lines.length === 0) return undefined;
  return { startLine, endLine: startLine + lines.length - 1 };
}

function evidenceKind(call: ToolCall, mutationVersion: number): DiscoveryEvidence["kind"] {
  if (call.name === "read_file") return "source";
  if (call.name === "list_files" || call.name === "search_files") return "navigation";
  if (call.name === "write_file" || call.name === "edit_file") return "mutation";
  if (call.name === "bash" && mutationVersion > 0 && isVerificationCommand(call)) {
    return "verification";
  }
  return "execution";
}

function isVerificationCommand(call: ToolCall): boolean {
  return call.name === "bash" && /^npm test(?:\s|$)/.test(String(call.arguments.command).trim());
}

function discoveryCallKey(call: ToolCall): string {
  const normalized = Object.fromEntries(
    Object.entries(call.arguments).sort(([left], [right]) => left.localeCompare(right)),
  );
  return `${call.name}:${JSON.stringify(normalized)}`;
}

function implementationInstruction(): string {
  return "Relevant implementation evidence is available. Complete the requested change and run npm test after the final mutation. Do not claim success without mutation and current verification evidence.";
}

function logPhaseTransition(phase: Phase, relevance: number): void {
  console.log(`[discovery] phase=${phase} evidence_relevant=${relevance}`);
}

function unresolved(
  messages: ChatMessage[],
  reason: string,
  state: {
    taskType: TaskType;
    mutationVersion: number;
    verifiedVersion: number;
    evidence: DiscoveryEvidence[];
  },
): AgentResult {
  const inspected = [...new Set(state.evidence.map((item) => item.target))].join(", ") || "none";
  const verified = state.mutationVersion > 0 && state.verifiedVersion === state.mutationVersion;
  const text =
    state.taskType === "change"
      ? `I could not complete the requested change: ${reason}. Mutation evidence: ${state.mutationVersion > 0 ? "present" : "missing"}; current npm test evidence: ${verified ? "present" : "missing or stale"}. Inspected: ${inspected}.`
      : `I could not establish a complete, grounded answer: ${reason}. Inspected: ${inspected}.`;
  console.log(`[discovery] status=limit_reached reason=${reason}`);
  messages.push({ role: "system", content: `Execution stopped: ${reason}` });
  messages.push({ role: "assistant", content: text });
  return { text, messages };
}

function appendAssistant(messages: ChatMessage[], completion: Completion): void {
  messages.push({
    role: "assistant",
    content: completion.text,
    ...(completion.toolCalls.length > 0 ? { tool_calls: completion.toolCalls } : {}),
  });
}
