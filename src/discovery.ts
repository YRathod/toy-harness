import type {
  ChatMessage,
  ClassificationResult,
  ClassifierBoolQuestion,
  ClassifierContext,
  ClassifierProvider,
} from "./types.js";

export type DiscoveryRoute = "general" | "project" | "unclear";
export type TaskType = "explain" | "change";

export interface RoutingDecision {
  route: DiscoveryRoute;
  taskType: TaskType;
  requiresImplementation: boolean;
}

export interface DiscoveryEvidence {
  tool: string;
  target: string;
  excerpt: string;
  kind: "navigation" | "source" | "mutation" | "verification" | "execution";
}

export interface DiscoveryAssessment {
  evidenceRelevant: number;
  candidateComplete: number;
  grounded: number;
  clarify: number;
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
          instructions: "Choose whether the user wants an explanation or a project modification.",
          criteria: {
            explain: "Explain, inspect, analyze, or answer without changing project files.",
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
    const decision = {
      route: routeAnswer.choice,
      taskType: routeAnswer.choice === "general" ? "explain" : taskAnswer.choice,
      requiresImplementation:
        routeAnswer.choice === "general"
          ? false
          : taskAnswer.choice === "change" || requiresImplementation,
    } satisfies RoutingDecision;
    console.log(
      `[discovery] route=${decision.route} taskType=${decision.taskType} requiresImplementation=${decision.requiresImplementation} confidence=${routeAnswer.confidence}`,
    );
    return decision;
  }

  async assessEvidence(
    question: string,
    evidence: DiscoveryEvidence[],
    history: ChatMessage[],
  ): Promise<number> {
    const result = await this.classify({
      state: {
        question,
        recentMessages: recentConversation(history),
        evidence: evidence.slice(-8),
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

  async assess(
    question: string,
    candidateAnswer: string,
    evidence: DiscoveryEvidence[],
    history: ChatMessage[],
    taskType: TaskType,
  ): Promise<DiscoveryAssessment> {
    const result = await this.classify({
      state: {
        question,
        taskType,
        recentMessages: recentConversation(history),
        candidateAnswer: candidateAnswer.slice(0, 4_000),
        evidence: evidence.slice(-8),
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
  return value === "explain" || value === "change";
}
