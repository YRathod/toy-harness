import { posix } from "node:path";
import {
  DiscoveryGate,
  EVIDENCE_CHUNK_LIMIT,
  type DiscoveryAssessment,
  type DiscoveryEvidence,
  type ImplementationPlan,
  type TaskType,
} from "./discovery.js";
import { logRunEvent } from "./run-log.js";
import type { ToolDefinition } from "./tools.js";
import type {
  ChatMessage,
  ChatProvider,
  ClassifierBoolQuestion,
  ClassifierProvider,
  Completion,
  RunTelemetry,
  ToolCall,
  ToolSpec,
} from "./types.js";

interface AgentOptions {
  provider: ChatProvider;
  implementationProvider?: ChatProvider;
  classifier: ClassifierProvider;
  tools: ToolDefinition[];
  maxDiscoveryAttempts?: number;
  maxDiscoverySteps?: number;
  relevanceQuestion?: ClassifierBoolQuestion;
}

export interface AgentResult {
  text: string;
  messages: ChatMessage[];
  blockedReason?: string;
  telemetry?: RunTelemetry;
}

type Phase = "discover" | "implement";
interface RunLogCursor {
  messageCount: number;
}
const DISCOVERY_TOOLS = new Set(["list_files", "search_files", "read_file"]);
const PLAN_READY_TOOL: ToolSpec = {
  type: "function",
  function: {
    name: "plan_ready",
    description:
      "Submit the completed discovery plan. For change tasks, this requests entry into implementation, or completes immediately with changes=[] when current code already satisfies the request. For plan tasks, this finalizes the read-only implementation plan. Call only after reading all required files and when the plan covers every requested change. The harness validates the plan against collected evidence.",
    parameters: {
      type: "object",
      properties: {
        changes: {
          type: "array",
          description: "One entry for every file to modify; use [] when current code already satisfies the request.",
          items: {
            type: "object",
            properties: {
              file: { type: "string", description: "Project-relative file to modify" },
              work: {
                type: "array",
                description: "Required changes to this file",
                items: { type: "string" },
              },
            },
            required: ["file", "work"],
          },
        },
        checks: {
          type: "array",
          description: "Commands or checks proving completion",
          items: { type: "string" },
        },
      },
      required: ["changes", "checks"],
    },
  },
};

export function createAgent({
  provider,
  implementationProvider = provider,
  classifier,
  tools,
  maxDiscoveryAttempts = 2,
  maxDiscoverySteps = 6,
  relevanceQuestion,
}: AgentOptions) {
  const registry = new Map(tools.map((definition) => [definition.spec.function.name, definition]));
  const discovery = new DiscoveryGate(classifier, undefined, undefined, relevanceQuestion);

  async function run(input: string, history: ChatMessage[]): Promise<AgentResult> {
    const telemetry: RunTelemetry = { modelTurns: [] };
    const result = await execute(input, history, telemetry);
    return { ...result, telemetry };
  }

  async function execute(
    input: string,
    history: ChatMessage[],
    telemetry: RunTelemetry,
  ): Promise<AgentResult> {
    const messages: ChatMessage[] = [...history, { role: "user", content: input }];
    const evidence: DiscoveryEvidence[] = [];
    const attemptedCalls = new Set<string>();
    const requiredTargets = new Set(extractImplementationTargets(input));
    const scopeSymbols = new Set<string>();
    let requirementText = input;
    const logCursor: RunLogCursor = { messageCount: 0 };
    const routing = await discovery.route(input, history);

    if (routing.route === "unclear") {
      return clarify(
        messages,
        "The request is ambiguous. Ask one concise question that resolves the missing user intent.",
        maxDiscoveryAttempts,
        telemetry,
        logCursor,
      );
    }
    if (routing.taskType === "change" || (routing.taskType === "plan" && routing.requiresCurrentCode)) {
      messages.push({ role: "system", content: discoveryInstruction() });
    }

    let phase: Phase = "discover";
    let discoverySteps = 0;
    let candidateAttempts = 0;
    let mutationVersion = 0;
    let verifiedVersion = 0;
    let planReadyWasAvailable = false;

    while (true) {
      const planReadyAvailable =
        (routing.taskType === "change" ||
          (routing.taskType === "plan" && routing.requiresCurrentCode)) &&
        phase === "discover" &&
        canExposePlanReady(evidence, requiredTargets);
      if (planReadyAvailable !== planReadyWasAvailable) {
        if (planReadyAvailable) {
          console.log("[discovery] plan_ready=available");
          messages.push({
            role: "system",
            content: planReadyInstruction(requiredTargets, scopeSymbols, routing.taskType),
          });
        }
        planReadyWasAvailable = planReadyAvailable;
      }

      const completion = await complete(messages, phase, planReadyAvailable, telemetry, logCursor);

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
          content:
            phase === "implement"
              ? "The previous tool call was incomplete. Return one complete edit_file call for an existing file with exact old_text and new_text, without prose or partial markup."
              : "The previous output contained a malformed tool call. Return either plain text or complete <tool_call>JSON</tool_call> blocks. Do not emit partial calls.",
        });
        continue;
      }

      appendAssistant(messages, completion);

      if (completion.toolCalls.some((call) => call.name === "plan_ready")) {
        const transition = await handlePlanReady(completion);
        if (transition.result) return transition.result;
        if (transition.accepted) {
          if (routing.taskType === "plan") {
            console.log("[discovery] status=plan_complete");
            return { text: completion.text, messages };
          }
          phase = "implement";
        }
        continue;
      }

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

        if (routing.taskType === "change" && phase === "discover") {
          console.log("[discovery] status=awaiting_plan_ready");
        } else if (routing.taskType === "plan" && routing.requiresCurrentCode && phase === "discover") {
          console.log("[discovery] status=awaiting_plan_ready");
        } else if (canAssess) {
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
              telemetry,
              logCursor,
            );
          }

          if (discovery.accepts(assessment)) {
            if (routing.taskType === "explain" || routing.taskType === "plan") {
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
          (routing.taskType === "change" ||
            (routing.taskType === "plan" && routing.requiresCurrentCode)) &&
          phase === "discover"
            ? unreadRequiredTargets(evidence, requiredTargets)
            : [];
        messages.push({
          role: "system",
          content:
            phase === "implement"
              ? `The change is not complete. Mutation version: ${mutationVersion}; verified version: ${verifiedVersion}. Use edit_file with exact old_text and new_text for existing files; use write_file only for new files. Run npm test after the final mutation and do not claim success without current verification.`
              : unreadTargets.length > 0
                ? targetInspectionInstruction(unreadTargets)
                : routing.taskType === "change" || (routing.taskType === "plan" && routing.requiresCurrentCode)
                  ? planReadyAvailable
                    ? "Continue discovery as needed. When your structured plan covers every requested change, call plan_ready as the only tool call; do not announce readiness in prose."
                    : "Continue discovery with the read tools. plan_ready becomes available after relevant source evidence and all required target reads are present."
                  : "The previous answer is not ready. If the path is known, call read_file directly. Use search_files for text or symbols and list_files for filenames. Read the relevant implementation; do not ask for discoverable paths.",
        });
        continue;
      }

      let discoveryLimitRejected = false;

      for (const call of completion.toolCalls) {
        logRunEvent("tool_call", { id: call.id, name: call.name, arguments: call.arguments });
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

        logRunEvent("tool_result", { id: call.id, name: call.name, content: result });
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
        if (call.name === "read_file") {
          const specification = isSpecificationFile(String(call.arguments.path));
          if (specification) {
            requirementText += `\n${result}`;
            const previousTargetCount = requiredTargets.size;
            for (const target of extractImplementationTargets(result)) requiredTargets.add(target);
            if (requiredTargets.size > previousTargetCount) {
              console.log(`[discovery] requiredTargets=${[...requiredTargets].join(",")}`);
            }
          }
          for (const symbol of extractRelevantSymbols(requirementText, result)) {
            scopeSymbols.add(symbol);
          }
          if (specification) {
            messages.push({
              role: "system",
              content: scopedDiscoveryInstruction(requiredTargets, scopeSymbols),
            });
          }
        }
        candidateAttempts = 0;
        if (kind === "mutation" || kind === "verification") {
          console.log(
            `[discovery] evidence=${kind} mutationVersion=${mutationVersion} verifiedVersion=${verifiedVersion}`,
          );
        }
      }

      if (routing.taskType === "change" && phase === "discover") {
        const unreadTargets = unreadRequiredTargets(evidence, requiredTargets);
        if (unreadTargets.length > 0) {
          messages.push({ role: "system", content: targetInspectionInstruction(unreadTargets) });
        }
      }

      if (discoveryLimitRejected) {
        return unresolved(messages, "Discovery step limit reached", taskState());
      }
    }

    async function handlePlanReady(
      completion: Completion,
    ): Promise<{ accepted: boolean; result?: AgentResult }> {
      const call = completion.toolCalls.find((candidate) => candidate.name === "plan_ready");
      if (!call) return { accepted: false };

      logRunEvent("tool_call", { id: call.id, name: call.name, arguments: call.arguments });
      if (phase === "discover") {
        discoverySteps += 1;
        console.log(`[discovery] step=${discoverySteps}/${maxDiscoverySteps}`);
      }

      let result = "Error: Plan not ready";
      let accepted = false;
      let noOpPlan: ImplementationPlan | undefined;
      const overDiscoveryLimit = phase === "discover" && discoverySteps > maxDiscoverySteps;

      if (overDiscoveryLimit) {
        result = "Error: Discovery step limit reached";
      } else if (
          (routing.taskType !== "change" &&
            !(routing.taskType === "plan" && routing.requiresCurrentCode)) ||
          phase !== "discover"
        ) {
        result = `Error: Tool plan_ready is unavailable during ${phase} phase`;
      } else if (completion.toolCalls.length !== 1) {
        result = "Error: plan_ready must be the only tool call in its turn; no calls were executed";
      } else {
        let plan: ImplementationPlan | undefined;
        try {
          plan = parseImplementationPlan(call.arguments);
        } catch (error: unknown) {
          result = `Error: ${error instanceof Error ? error.message : String(error)}`;
        }

        if (plan) {
          const unreadTargets = unreadRequiredTargets(evidence, requiredTargets);
          if (!canExposePlanReady(evidence, requiredTargets)) {
            result =
              unreadTargets.length > 0
                ? `Error: ${targetInspectionInstruction(unreadTargets)}`
                : "Error: Discovery is incomplete. Read relevant source evidence before calling plan_ready.";
          } else {
            const assessment = await discovery.assessPlan(
              input,
              plan,
              evidence,
              history,
              requiredTargets,
            );
            if (discovery.acceptsPlan(assessment)) {
              accepted = true;
              candidateAttempts = 0;
              if (routing.taskType === "plan") {
                console.log("[discovery] plan_ready=accepted taskType=plan");
                result = "Plan accepted. The implementation plan is complete.";
              } else if (plan.changes.length === 0) {
                noOpPlan = plan;
                console.log("[discovery] plan_ready=accepted no_op=true");
                result = "Plan accepted. Current code already satisfies the request; no changes are needed.";
              } else {
                logPhaseTransition("implement");
                result = "Plan accepted. Entering implement phase.";
              }
            } else {
              result = `Error: Plan not ready. plan_complete=${assessment.planComplete}; grounded=${assessment.grounded}. Revise the plan using the collected evidence and call plan_ready again.`;
            }
          }
        }
      }

      logRunEvent("tool_result", { id: call.id, name: call.name, content: result });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: result,
      });
      if (noOpPlan) {
        const text = noOpCompletion(noOpPlan.checks);
        messages.push({ role: "assistant", content: text });
        return { accepted: true, result: { text, messages } };
      }
      if (accepted && routing.taskType === "change") messages.push({ role: "system", content: implementationInstruction() });
      if (overDiscoveryLimit) {
        return {
          accepted: false,
          result: unresolved(messages, "Discovery step limit reached", taskState()),
        };
      }
      return { accepted };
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

  async function complete(
    messages: ChatMessage[],
    phase: Phase | "none",
    planReadyAvailable: boolean,
    telemetry: RunTelemetry,
    logCursor: RunLogCursor,
  ): Promise<Completion> {
    const availableTools =
      phase === "none"
        ? undefined
        : [
            ...tools
              .filter(
                (definition) =>
                  phase === "implement" || DISCOVERY_TOOLS.has(definition.spec.function.name),
              )
              .map((definition) => definition.spec),
            ...(planReadyAvailable ? [PLAN_READY_TOOL] : []),
          ];
    logNewMessages(messages, logCursor);
    logRunEvent("model_request", {
      phase,
      provider: phase === "implement" ? "implementation" : "discovery",
      tools: availableTools?.map((spec) => spec.function.name) ?? [],
    });
    const activeProvider = phase === "implement" ? implementationProvider : provider;
    const completion = await activeProvider.complete(
      messages,
      availableTools ? { tools: availableTools } : {},
    );
    telemetry.modelTurns.push({
      phase: phase === "none" ? "clarify" : phase,
      inputTokens: completion.usage.inputTokens,
      outputTokens: completion.usage.outputTokens,
      toolCalls: completion.toolCalls.map((call) => call.name),
    });
    logRunEvent("model_response", { completion });
    return completion;
  }

  async function clarify(
    messages: ChatMessage[],
    instruction: string,
    maxAttempts: number,
    telemetry: RunTelemetry,
    logCursor: RunLogCursor,
  ): Promise<AgentResult> {
    messages.push({ role: "system", content: instruction });

    for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
      const completion = await complete(messages, "none", false, telemetry, logCursor);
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

function parseImplementationPlan(args: ToolCall["arguments"]): ImplementationPlan {
  if (!Array.isArray(args.changes)) {
    throw new Error("plan_ready changes must be an array; use [] when no changes are needed");
  }
  const changes = args.changes.map((value) => {
    if (!isRecord(value) || typeof value.file !== "string" || value.file.trim().length === 0) {
      throw new Error("plan_ready each change requires a file");
    }
    return {
      file: normalizePath(value.file.trim()),
      work: requiredStringList(value.work, "plan_ready work"),
    };
  });
  return {
    changes,
    checks: requiredStringList(args.checks, "plan_ready checks"),
  };
}

function requiredStringList(value: unknown, label: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== "string" || item.trim().length === 0)
  ) {
    throw new Error(`${label} must contain at least one non-empty string`);
  }
  return value.map((item) => item.trim());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canExposePlanReady(
  evidence: DiscoveryEvidence[],
  requiredTargets: Iterable<string>,
): boolean {
  return (
    evidence.some((item) => item.kind === "source") &&
    unreadRequiredTargets(evidence, requiredTargets).length === 0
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

function extractRelevantSymbols(requirement: string, source: string): string[] {
  const normalizedRequirement = requirement.toLowerCase();
  const symbols = new Set<string>();
  const declarations = [
    /\b(?:interface|type|class)\s+([A-Za-z_]\w*)/g,
    /\basync\s+([A-Za-z_]\w*)\s*\(/g,
  ];
  for (const pattern of declarations) {
    for (const match of source.matchAll(pattern)) {
      const name = match[1];
      if (name && normalizedRequirement.includes(name.toLowerCase())) symbols.add(name);
    }
  }
  return [...symbols].map((name) => (source.includes(`async ${name}(`) ? `${name}()` : name));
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

function discoveryInstruction(): string {
  return "Inspect the request and current implementation with the available read tools. Read explicitly named files directly and avoid broad listing or searches when the target is known. A structured plan-submission tool becomes available only after relevant source evidence and all required target reads are present. Do not announce implementation readiness in prose.";
}

function scopedDiscoveryInstruction(
  requiredTargets: Iterable<string>,
  symbols: Iterable<string>,
): string {
  const targets = [...requiredTargets];
  const symbolList = [...symbols];
  return `Discovery scope: ${targets.length > 0 ? targets.join(", ") : "relevant implementation files"}. Candidate symbols to verify or locate: ${symbolList.length > 0 ? symbolList.join(", ") : "requested types and methods"}. Keep inspection within this scope unless a specific dependency is missing. Do not search unrelated provider or network implementation.`;
}

function planReadyInstruction(
  requiredTargets: Iterable<string>,
  symbols: Iterable<string>,
  taskType: TaskType,
): string {
  const targetList = [...requiredTargets].join(", ") || "required implementation files";
  const symbolList = [...symbols].join(", ") || "requested types and methods";
  const acceptedMessage =
    taskType === "plan"
      ? "If accepted, the plan is complete and will be returned as the final answer."
      : "If accepted with changes, use edit_file with exact old_text and new_text next turn; an accepted no-op completes immediately.";
  // The previous prompt allowed broad searches after target coverage; fallback is now targeted.
  return `All required targets are read and plan_ready is enabled. Scope: ${targetList}. Relevant symbols: ${symbolList}. If current evidence shows the request is already implemented, call plan_ready now with changes: [] and checks; do not invent edits or inspect further. Otherwise, once your plan covers every requested change, call it next with each file, required work, and a checks array of completion commands as the only tool call. Inspect only specifically named missing evidence within this scope; avoid broad searches. ${acceptedMessage} If rejected, revise the plan or inspect named gaps using the feedback.`;
}

function noOpCompletion(checks: string[]): string {
  return [
    "No changes needed; the collected current-code evidence supports that the request is already implemented.",
    "Suggested checks (not run):",
    ...checks.map((check) => `- ${check}`),
  ].join("\n");
}

function implementationInstruction(): string {
  return "The implementation plan is accepted. Use edit_file with exact old_text and new_text for existing files; use write_file only for new files. Complete the planned changes and run npm test after the final mutation. Do not claim success without mutation and current verification evidence.";
}

function logPhaseTransition(phase: Phase): void {
  console.log(`[discovery] phase=${phase} plan_ready=accepted`);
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
  return { text, messages, blockedReason: reason };
}

function logNewMessages(messages: ChatMessage[], cursor: RunLogCursor): void {
  for (const message of messages.slice(cursor.messageCount)) {
    if (message.role === "system" || message.role === "user") {
      logRunEvent("message", { message });
    }
  }
  cursor.messageCount = messages.length;
}

function appendAssistant(messages: ChatMessage[], completion: Completion): void {
  messages.push({
    role: "assistant",
    content: completion.text,
    ...(completion.toolCalls.length > 0 ? { tool_calls: completion.toolCalls } : {}),
  });
}
