import type {
  ChatMessage,
  ClassificationResult,
  ClassifierBoolQuestion,
  ClassifierContext,
  ClassifierProvider,
} from "./types.js";

export const EVIDENCE_CHUNK_LIMIT = 2_000;
const CLASSIFIER_EVIDENCE_LIMIT = 16_000;

export type DiscoveryRoute = "general" | "project" | "unclear";
export type TaskType = "explain" | "plan" | "change";

export interface RoutingDecision {
  route: DiscoveryRoute;
  taskType: TaskType;
  requiresImplementation: boolean; // File contents are needed.
  requiresCurrentCode: boolean;    // Existing implementation must be inspected.
}

export interface DiscoveryEvidence {
  tool: string;
  target: string;
  excerpt: string;
  kind: "navigation" | "source" | "mutation" | "verification" | "execution";
  startLine?: number;
  endLine?: number;
  outcome?: "success" | "error";
}

export interface DiscoveryAssessment {
  evidenceRelevant: number;
  candidateComplete: number;
  grounded: number;
  clarify: number;
}

export interface ImplementationPlan {
  changes: Array<{ file: string; work: string[] }>;
  checks: string[];
}

export interface PlanAssessment {
  planComplete: number;
  grounded: number;
}

export class DiscoveryGate {
  constructor(
    private readonly classifier: ClassifierProvider,
    private readonly acceptanceThreshold = 0.75,
    private readonly clarificationThreshold = 0.5,
    private readonly relevance: ClassifierBoolQuestion = defaultRelevanceQuestion(),
  ) {}

  async route(question: string, history: ChatMessage[]): Promise<RoutingDecision> {
    const result = await this.classify({
      state: { question, recentMessages: recentConversation(history) },
      questions: {
        route: {
          type: "choice",
          instructions: "Choose the information needed to handle this request.",
          criteria: {
            general: "General programming knowledge is sufficient without project facts.",
            project: "The request requires inspecting or changing this project.",
            unclear: "The user must clarify the intended task before useful work can begin.",
          },
        },
        taskType: {
          type: "choice",
          instructions: "Choose whether the user wants an explanation, an implementation plan, or a project modification.",
          criteria: {
            explain: "Explain, inspect, analyze, or answer without changing project files.",
            plan: "Produce concrete implementation steps without modifying files.",
            change: "Create, edit, fix, implement, test, or otherwise change the project.",
          },
        },
        requiresImplementation: {
          type: "bool",
          instructions: "Decide whether file contents are required instead of navigation alone.",
          criteria: {
            true: "The request requires reading source, configuration, or other file contents.",
            false: "Directory listings or search locations alone can satisfy the request.",
          },
        },
        requiresCurrentCode: {
          type: "bool",
          instructions: "Decide whether the existing implementation must be inspected to handle this request.",
          criteria: {
            true: "The plan or change targets existing project behavior and current code must be inspected.",
            false: "The request is conceptual or explicitly document-only planning.",
          },
        },
      },
    });
    const routeAnswer = result.answers.route;
    const taskAnswer = result.answers.taskType;
    if (routeAnswer?.type !== "choice" || !isRoute(routeAnswer.choice)) {
      throw new Error("Classifier returned an invalid discovery route");
    }
    if (taskAnswer?.type !== "choice" || !isTaskType(taskAnswer.choice)) {
      throw new Error("Classifier returned an invalid task type");
    }
    const requiresImplementation = boolAnswer(result, "requiresImplementation") >= 0.5;
    const requiresCurrentCode = boolAnswer(result, "requiresCurrentCode") >= 0.5;
    const decision = {
      route: routeAnswer.choice,
      taskType: routeAnswer.choice === "general" ? "explain" : taskAnswer.choice,
      requiresImplementation:
        routeAnswer.choice === "general"
          ? false
          : taskAnswer.choice === "change" || requiresImplementation,
      requiresCurrentCode:
        routeAnswer.choice === "general"
          ? false
          : taskAnswer.choice === "change"
            ? true
            : taskAnswer.choice === "plan"
              ? requiresCurrentCode
              : false,
    } satisfies RoutingDecision;
    console.log(
      `[discovery] route=${decision.route} taskType=${decision.taskType} requiresImplementation=${decision.requiresImplementation} requiresCurrentCode=${decision.requiresCurrentCode} confidence=${routeAnswer.confidence}`,
    );
    return decision;
  }

  async assessEvidence(
    question: string,
    evidence: DiscoveryEvidence[],
    history: ChatMessage[],
    requiredTargets: Iterable<string> = [],
  ): Promise<number> {
    const selection = selectClassifierEvidence(evidence, requiredTargets);
    logEvidenceSelection(selection);
    const result = await this.classify({
      state: {
        question,
        recentMessages: recentConversation(history),
        evidence: selection.items,
      },
      questions: {
        evidence_relevant: this.relevance,
      },
    });
    const probability = boolAnswer(result, "evidence_relevant");
    console.log(
      `[discovery] evidence_relevant=${probability} threshold=${this.acceptanceThreshold}`,
    );
    return probability;
  }

  async assessPlan(
    question: string,
    plan: ImplementationPlan,
    evidence: DiscoveryEvidence[],
    history: ChatMessage[],
    requiredTargets: Iterable<string> = [],
  ): Promise<PlanAssessment> {
    const selection = selectClassifierEvidence(evidence, requiredTargets);
    logEvidenceSelection(selection);
    const result = await this.classify({
      state: {
        question,
        recentMessages: recentConversation(history),
        implementationPlan: JSON.stringify(plan).slice(0, 4_000),
        evidence: selection.items,
      },
      questions: {
        plan_complete: {
          type: "bool",
          instructions: "Judge whether the implementation plan covers the original request.",
          criteria: {
            true: "Every requested change is mapped to concrete file-level work with completion checks, or current evidence shows the request is already implemented and changes is empty with checks.",
            false: "Requested work or affected files are missing, the plan only restates the request, or a no-op claim is unsupported by current evidence.",
          },
        },
        grounded: {
          type: "bool",
          instructions: "Check whether the plan is supported by the collected evidence.",
          criteria: {
            true: "Planned files and current-code assumptions are supported by the evidence.",
            false: "The plan contains unsupported current-code assumptions or targets the wrong implementation.",
          },
        },
      },
    });
    const assessment = {
      planComplete: boolAnswer(result, "plan_complete"),
      grounded: boolAnswer(result, "grounded"),
    };
    console.log(
      `[discovery] plan_complete=${assessment.planComplete} grounded=${assessment.grounded} threshold=${this.acceptanceThreshold}`,
    );
    return assessment;
  }

  async assess(
    question: string,
    candidateAnswer: string,
    evidence: DiscoveryEvidence[],
    history: ChatMessage[],
    taskType: TaskType,
    requiredTargets: Iterable<string> = [],
  ): Promise<DiscoveryAssessment> {
    const selection = selectClassifierEvidence(evidence, requiredTargets);
    logEvidenceSelection(selection);
    const result = await this.classify({
      state: {
        question,
        taskType,
        recentMessages: recentConversation(history),
        candidateAnswer: candidateAnswer.slice(0, 4_000),
        evidence: selection.items,
      },
      questions: {
        evidence_relevant: this.relevance,
        candidate_complete: {
          type: "bool",
          instructions: "Judge whether the candidate completes the original request.",
          criteria: {
            true: "It directly provides the requested findings or accurately reports completed changes and verification.",
            false: "It offers to inspect, asks for a discoverable path, gives unrelated findings, or omits requested work.",
          },
        },
        grounded: {
          type: "bool",
          instructions: "Check only the factual support for candidate claims.",
          criteria: {
            true: "Every project-specific claim in the candidate is supported by the evidence.",
            false: "The candidate contains unsupported project claims.",
          },
        },
        clarify: {
          type: "bool",
          instructions: "Decide whether only the user can resolve the remaining intent.",
          criteria: {
            true: "The missing intent cannot be discovered from the project.",
            false: "The agent should answer or continue inspecting the project.",
          },
        },
      },
    });
    const assessment = {
      evidenceRelevant: boolAnswer(result, "evidence_relevant"),
      candidateComplete: boolAnswer(result, "candidate_complete"),
      grounded: boolAnswer(result, "grounded"),
      clarify: boolAnswer(result, "clarify"),
    };
    console.log(
      `[discovery] evidence_relevant=${assessment.evidenceRelevant} candidate_complete=${assessment.candidateComplete} grounded=${assessment.grounded} clarify=${assessment.clarify}`,
    );
    console.log(
      `[discovery] acceptanceThreshold=${this.acceptanceThreshold} clarificationThreshold=${this.clarificationThreshold}`,
    );
    return assessment;
  }

  acceptsPlan(assessment: PlanAssessment): boolean {
    return (
      assessment.planComplete >= this.acceptanceThreshold &&
      assessment.grounded >= this.acceptanceThreshold
    );
  }

  accepts(assessment: DiscoveryAssessment): boolean {
    return (
      assessment.clarify < this.clarificationThreshold &&
      assessment.evidenceRelevant >= this.acceptanceThreshold &&
      assessment.candidateComplete >= this.acceptanceThreshold &&
      assessment.grounded >= this.acceptanceThreshold
    );
  }

  needsClarification(assessment: DiscoveryAssessment): boolean {
    return (
      assessment.evidenceRelevant >= this.acceptanceThreshold &&
      assessment.clarify >= this.clarificationThreshold
    );
  }

  isRelevant(probability: number): boolean {
    return probability >= this.acceptanceThreshold;
  }

  private async classify(context: ClassifierContext): Promise<ClassificationResult> {
    console.log(`\n[harness → classifier]\n${JSON.stringify(context, null, 2)}`);
    try {
      const result = await this.classifier.classify(context);
      console.log(`\n[classifier → harness]\n${JSON.stringify(result, null, 2)}`);
      return result;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`\n[classifier → harness]\nError: ${message}`);
      throw error;
    }
  }
}

interface EvidenceSelection {
  items: DiscoveryEvidence[];
  omitted: DiscoveryEvidence[];
  characters: number;
}

function selectClassifierEvidence(
  evidence: DiscoveryEvidence[],
  requiredTargets: Iterable<string>,
): EvidenceSelection {
  const required = new Set([...requiredTargets].map(normalizeClassifierPath));
  const prioritized = evidence
    .map((item, index) => ({ item, index, rank: classifierEvidenceRank(item, required) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index);

  const selected: Array<{ item: DiscoveryEvidence; index: number }> = [];
  const omitted: DiscoveryEvidence[] = [];
  let characters = 0;

  for (const candidate of prioritized) {
    const item = boundClassifierChunk(candidate.item);
    if (characters + item.excerpt.length > CLASSIFIER_EVIDENCE_LIMIT) {
      omitted.push(candidate.item);
      continue;
    }
    selected.push({ item, index: candidate.index });
    characters += item.excerpt.length;
  }

  selected.sort((left, right) => left.index - right.index);
  return { items: selected.map(({ item }) => item), omitted, characters };
}

function classifierEvidenceRank(item: DiscoveryEvidence, requiredTargets: Set<string>): number {
  if (item.kind === "source" && requiredTargets.has(normalizeClassifierPath(item.target))) return 0;
  if (item.kind === "source") return 1;
  if (item.kind === "mutation" || item.kind === "verification" || item.outcome === "error") {
    return 2;
  }
  if (item.kind === "navigation") return 3;
  return 4;
}

function boundClassifierChunk(item: DiscoveryEvidence): DiscoveryEvidence {
  if (item.excerpt.length <= EVIDENCE_CHUNK_LIMIT) return item;
  const excerpt =
    item.kind === "verification" || item.kind === "execution"
      ? item.excerpt.slice(-EVIDENCE_CHUNK_LIMIT)
      : item.excerpt.slice(0, EVIDENCE_CHUNK_LIMIT);
  const bounded = { ...item, excerpt };

  if (item.kind === "source" && item.startLine !== undefined && item.endLine !== undefined) {
    const numberedLines = [...excerpt.matchAll(/(?:^|\n)(\d+): /g)];
    if (numberedLines.length > 0) {
      bounded.endLine = Number(numberedLines.at(-1)?.[1]);
    } else {
      bounded.endLine = Math.min(
        item.endLine,
        item.startLine + excerpt.split(/\r?\n/).length - 1,
      );
    }
  }
  return bounded;
}

function normalizeClassifierPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function logEvidenceSelection(selection: EvidenceSelection): void {
  if (selection.omitted.length === 0) return;
  const targets = [...new Set(selection.omitted.map((item) => item.target))].join(",");
  console.log(
    `[discovery] evidence_selection kept=${selection.items.length} omitted=${selection.omitted.length} characters=${selection.characters} limit=${CLASSIFIER_EVIDENCE_LIMIT} omittedTargets=${targets}`,
  );
}

export function defaultRelevanceQuestion(): ClassifierBoolQuestion {
  return {
    type: "bool",
    instructions: "Judge whether the evidence contains the facts needed for the original request.",
    criteria: {
      true: "The relevant implementation or other necessary facts are present.",
      false: "Relevant evidence is missing or only unrelated navigation or configuration was inspected.",
    },
  };
}

function recentConversation(messages: ChatMessage[]): Array<{
  role: "user" | "assistant";
  content: string;
}> {
  return messages
    .filter(
      (message): message is ChatMessage & { role: "user" | "assistant" } =>
        (message.role === "user" || message.role === "assistant") && message.content.trim().length > 0,
    )
    .slice(-4)
    .map(({ role, content }) => ({ role, content: content.slice(0, 1_500) }));
}

function boolAnswer(result: ClassificationResult, id: string): number {
  const answer = result.answers[id];
  if (answer?.type !== "bool") throw new Error(`Classifier returned an invalid ${id} answer`);
  return answer.probability;
}

function isRoute(value: string): value is DiscoveryRoute {
  return value === "general" || value === "project" || value === "unclear";
}

function isTaskType(value: string): value is TaskType {
  return value === "explain" || value === "plan" || value === "change";
}
