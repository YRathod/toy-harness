import type {
  ClassificationResult,
  ClassifierAnswer,
  ClassifierContext,
  ClassifierProvider,
  JsonObject,
  TokenUsage,
} from "./types.js";

export interface SarvamProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class SarvamProvider implements ClassifierProvider {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SarvamProviderOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.SARVAM_API_KEY;
    this.baseUrl = (
      options.baseUrl ?? process.env.SARVAM_BASE_URL ?? "https://api.sarvam.ai/v2/"
    ).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
  }

  async classify(context: ClassifierContext): Promise<ClassificationResult> {
    if (!this.apiKey) throw new Error("Set SARVAM_API_KEY before using SarvamProvider");

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/systemone`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "api-subscription-key": this.apiKey,
        },
        body: JSON.stringify({
          model: "sarvam-prism",
          state: context.state,
          questions: Object.fromEntries(
            Object.entries(context.questions).map(([id, question]) => [
              id,
              question.type === "bool" ? { ...question, type: "noul" } : question,
            ]),
          ),
        }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (cause) {
      throw new Error(`Cannot reach Sarvam at ${this.baseUrl}`, { cause });
    }

    const result = (await response.json()) as unknown;
    if (!response.ok) {
      throw new Error(`Sarvam request failed (${response.status}): ${errorMessage(result)}`);
    }
    if (!isRecord(result) || !isRecord(result.answers)) {
      throw new Error("Sarvam returned an invalid response");
    }

    return {
      answers: parseAnswers(result.answers, context),
      usage: parseUsage(result.usage),
    };
  }
}

function parseAnswers(
  value: Record<string, unknown>,
  context: ClassifierContext,
): Record<string, ClassifierAnswer> {
  const answers: Record<string, ClassifierAnswer> = {};

  for (const [id, question] of Object.entries(context.questions)) {
    const answer = value[id];
    if (!isRecord(answer)) throw new Error(`Sarvam did not return an answer for ${id}`);

    if (question.type === "choice") {
      if (answer.type !== "choice" || typeof answer.choice !== "string") {
        throw new Error(`Sarvam returned an invalid choice answer for ${id}`);
      }
      answers[id] = {
        type: "choice",
        choice: answer.choice,
        probabilities: parseProbabilities(answer.probabilities, id),
        confidence: requiredNumber(answer.confidence, `confidence for ${id}`),
      };
    } else if (question.type === "score") {
      if (answer.type !== "score") {
        throw new Error(`Sarvam returned an invalid score answer for ${id}`);
      }
      answers[id] = {
        type: "score",
        score: requiredNumber(answer.score, `score for ${id}`),
        confidence: requiredNumber(answer.confidence, `confidence for ${id}`),
      };
    } else {
      if (answer.type !== "noul") {
        throw new Error(`Sarvam returned an invalid bool answer for ${id}`);
      }
      answers[id] = {
        type: "bool",
        probability: requiredNumber(answer.noul, `probability for ${id}`),
      };
    }
  }

  return answers;
}

function parseProbabilities(value: unknown, id: string): Record<string, number> {
  if (!isRecord(value)) throw new Error(`Sarvam returned invalid probabilities for ${id}`);
  return Object.fromEntries(
    Object.entries(value).map(([key, probability]) => [
      key,
      requiredNumber(probability, `probability for ${id}.${key}`),
    ]),
  );
}

function parseUsage(value: unknown): TokenUsage {
  if (!isRecord(value)) return { inputTokens: 0, outputTokens: 0 };
  return {
    inputTokens: tokenCount(value.input_tokens),
    outputTokens: tokenCount(value.output_tokens),
  };
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function requiredNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Sarvam returned an invalid ${field}`);
  }
  return value;
}

function errorMessage(value: unknown): string {
  if (!isRecord(value)) return "Unknown provider error";
  if (typeof value.error === "string") return value.error;
  if (typeof value.message === "string") return value.message;
  if (isRecord(value.error) && typeof value.error.message === "string") {
    return value.error.message;
  }
  return "Unknown provider error";
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
