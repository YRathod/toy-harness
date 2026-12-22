import type {
  ChatMessage,
  ClassificationResult,
  ClassifierContext,
  ClassifierProvider,
} from "./types.js";

export type DiscoveryRoute = "general" | "project" | "unclear";

export interface DiscoveryEvidence {
  tool: string;
  target: string;
  excerpt: string;
}

export interface DiscoveryAssessment {
  answerable: number;
  grounded: number;
  clarify: number;
}

export class DiscoveryGate {
  constructor(
    private readonly classifier: ClassifierProvider,
    private readonly threshold = 0.5,
  ) {}

  async route(question: string, history: ChatMessage[]): Promise<DiscoveryRoute> {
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
      },
    });
    const answer = result.answers.route;
    if (answer?.type !== "choice" || !isRoute(answer.choice)) {
      throw new Error("Classifier returned an invalid discovery route");
    }
    console.log(`[discovery] route=${answer.choice} confidence=${answer.confidence}`);
    return answer.choice;
  }

  async assess(
    question: string,
    candidateAnswer: string,
    evidence: DiscoveryEvidence[],
    history: ChatMessage[],
  ): Promise<DiscoveryAssessment> {
    const result = await this.classify({
      state: {
        question,
        recentMessages: recentConversation(history),
        candidateAnswer: candidateAnswer.slice(0, 4_000),
        evidence: evidence.slice(-8),
      },
      questions: {
        answerable: {
          type: "bool",
          instructions: "Judge whether the evidence can answer the original request completely.",
          criteria: {
            true: "The collected evidence is sufficient for a complete, correct answer.",
            false: "Relevant evidence is missing or the request cannot be answered yet.",
          },
        },
        grounded: {
          type: "bool",
          instructions: "Check the candidate answer against the collected evidence.",
          criteria: {
            true: "Every project-specific claim in the candidate is supported by the evidence.",
            false: "The candidate omits required findings or contains unsupported project claims.",
          },
        },
        clarify: {
          type: "bool",
          instructions: "Decide whether further inspection requires clarification from the user.",
          criteria: {
            true: "The user's intent is ambiguous and cannot be resolved from project evidence.",
            false: "The agent should answer or continue inspecting the project.",
          },
        },
      },
    });
    const assessment = {
      answerable: boolAnswer(result, "answerable"),
      grounded: boolAnswer(result, "grounded"),
      clarify: boolAnswer(result, "clarify"),
    };
    console.log(
      `[discovery] answerable=${assessment.answerable} grounded=${assessment.grounded} clarify=${assessment.clarify}`,
    );
    return assessment;
  }

  accepts(assessment: DiscoveryAssessment): boolean {
    return (
      assessment.clarify < this.threshold &&
      assessment.answerable >= this.threshold &&
      assessment.grounded >= this.threshold
    );
  }

  needsClarification(assessment: DiscoveryAssessment): boolean {
    return assessment.clarify >= this.threshold;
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
