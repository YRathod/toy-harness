export type JsonObject = Record<string, unknown>;

export interface ToolCall {
  id: string;
  name: string;
  arguments: JsonObject;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: JsonObject;
  };
}

export interface CompleteOptions {
  maxNewTokens?: number;
  temperature?: number;
  tools?: ToolSpec[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface Completion {
  text: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  thinking?: string;
  thinkingSignature?: string;
  malformed?: {
    message: string;
    rawText: string;
  };
}

export interface ModelTurnUsage {
  phase: "discover" | "implement" | "clarify";
  inputTokens: number;
  outputTokens: number;
  toolCalls: string[];
}

export interface RunTelemetry {
  modelTurns: ModelTurnUsage[];
}

export interface ChatProvider {
  complete(messages: ChatMessage[], options?: CompleteOptions): Promise<Completion>;
}

export interface ClassifierChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface ClassifierScoreQuestion {
  type: "score";
  instructions: string;
  criteria: string[];
}

export interface ClassifierBoolQuestion {
  type: "bool";
  instructions: string;
  criteria: { true: string; false: string };
}

export type ClassifierQuestion =
  | ClassifierChoiceQuestion
  | ClassifierScoreQuestion
  | ClassifierBoolQuestion;

export interface ClassifierContext {
  state: JsonObject;
  questions: Record<string, ClassifierQuestion>;
}

export interface ClassifierChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface ClassifierScoreAnswer {
  type: "score";
  score: number;
  confidence: number;
}

export interface ClassifierBoolAnswer {
  type: "bool";
  probability: number;
}

export type ClassifierAnswer =
  | ClassifierChoiceAnswer
  | ClassifierScoreAnswer
  | ClassifierBoolAnswer;

export interface ClassificationResult {
  answers: Record<string, ClassifierAnswer>;
  usage: TokenUsage;
}

export interface ClassifierProvider {
  classify(context: ClassifierContext): Promise<ClassificationResult>;
}
