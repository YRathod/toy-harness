import { createAgent } from "./agent.js";
import type { DiscoveryAssessment, DiscoveryEvidence, DiscoveryRoute } from "./discovery.js";
import { assertEqual, type TestCase } from "./harness.js";
import type { ToolDefinition } from "./tools.js";
import type {
  ChatMessage,
  ChatProvider,
  ClassificationResult,
  ClassifierContext,
  ClassifierProvider,
  CompleteOptions,
  Completion,
  ToolCall,
} from "./types.js";

interface ChatRequest {
  messages: ChatMessage[];
  options?: CompleteOptions;
}

export const agentTests: TestCase[] = [
  {
    name: "general questions do not require project evidence",
    run: async () => {
      const requests: ChatRequest[] = [];
      const reads: string[] = [];
      const agent = createAgent({
        provider: fakeChat([completion("A Map stores key-value pairs.")], requests),
        classifier: fakeClassifier("general"),
        tools: [fakeReadTool(reads)],
      });

      const result = await quiet(() => agent.run("What is a JavaScript Map?", []));

      assertEqual(result.text, "A Map stores key-value pairs.");
      assertEqual(reads.length, 0);
      assertEqual(requests.length, 1);
    },
  },
  {
    name: "a project answer without evidence triggers discovery",
    run: async () => {
      const requests: ChatRequest[] = [];
      const reads: string[] = [];
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("This is a Node.js project."),
            completion("", [readCall("src/tools.ts")]),
            completion("The registry maps tool names to definitions."),
          ],
          requests,
        ),
        classifier: fakeClassifier(
          "project",
          [{ answerable: 0.95, grounded: 0.9, clarify: 0.05 }],
          contexts,
        ),
        tools: [fakeReadTool(reads)],
      });

      const result = await quiet(() => agent.run("How does the tool registry work?", []));

      assertEqual(result.text, "The registry maps tool names to definitions.");
      assertEqual(reads.join(","), "src/tools.ts");
      assertEqual(requests.length, 3);
      assertEqual(
        requests[1]?.messages.some(
          (message) => message.role === "system" && message.content.includes("not ready"),
        ),
        true,
      );
      const evidence = contexts[1]?.state.evidence as DiscoveryEvidence[];
      assertEqual(evidence[0]?.target, "src/tools.ts");
    },
  },
  {
    name: "insufficient evidence triggers another discovery round",
    run: async () => {
      const requests: ChatRequest[] = [];
      const reads: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [readCall("package.json")]),
            completion("The registry is the npm build script."),
            completion("", [readCall("src/agent.ts")]),
            completion("The registry is a Map used for name lookup and execution."),
          ],
          requests,
        ),
        classifier: fakeClassifier("project", [
          { answerable: 0.2, grounded: 0.1, clarify: 0.05 },
          { answerable: 0.95, grounded: 0.95, clarify: 0.05 },
        ]),
        tools: [fakeReadTool(reads)],
      });

      const result = await quiet(() => agent.run("How does the tool registry work?", []));

      assertEqual(result.text, "The registry is a Map used for name lookup and execution.");
      assertEqual(reads.join(","), "package.json,src/agent.ts");
      assertEqual(requests.length, 4);
    },
  },
  {
    name: "an unclear request produces a clarification without tools",
    run: async () => {
      const requests: ChatRequest[] = [];
      const reads: string[] = [];
      const agent = createAgent({
        provider: fakeChat([completion("Which registry do you mean?")], requests),
        classifier: fakeClassifier("unclear"),
        tools: [fakeReadTool(reads)],
      });

      const result = await quiet(() => agent.run("Explain the registry", []));

      assertEqual(result.text, "Which registry do you mean?");
      assertEqual(reads.length, 0);
      assertEqual(requests[0]?.options?.tools, undefined);
    },
  },
  {
    name: "failed reads do not count as discovery evidence",
    run: async () => {
      const requests: ChatRequest[] = [];
      const reads: string[] = [];
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [readCall("missing.ts")]),
            completion("I could not find the implementation."),
            completion("", [readCall("src/agent.ts")]),
            completion("The implementation catches tool errors."),
          ],
          requests,
        ),
        classifier: fakeClassifier(
          "project",
          [{ answerable: 0.9, grounded: 0.9, clarify: 0.05 }],
          contexts,
        ),
        tools: [
          fakeReadTool(reads, (path) => {
            if (path === "missing.ts") throw new Error("File not found");
            return "Tool errors are caught and returned to the model.";
          }),
        ],
      });

      const result = await quiet(() => agent.run("Explain tool error handling", []));

      assertEqual(result.text, "The implementation catches tool errors.");
      assertEqual(reads.join(","), "missing.ts,src/agent.ts");
      assertEqual(contexts.length, 2);
    },
  },
  {
    name: "the readiness gate can request clarification after inspection",
    run: async () => {
      const requests: ChatRequest[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [readCall("src/agent.ts")]),
            completion("The registry probably works like a package registry."),
            completion("Do you mean the tool registry in src/agent.ts?"),
          ],
          requests,
        ),
        classifier: fakeClassifier("project", [
          { answerable: 0.4, grounded: 0.8, clarify: 0.9 },
        ]),
        tools: [fakeReadTool([])],
      });

      const result = await quiet(() => agent.run("Explain the registry", []));

      assertEqual(result.text, "Do you mean the tool registry in src/agent.ts?");
      assertEqual(requests.length, 3);
      assertEqual(requests[2]?.options?.tools, undefined);
    },
  },
  {
    name: "the discovery limit forces a bounded text-only answer",
    run: async () => {
      const requests: ChatRequest[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("A generic guess."),
            completion("Another generic guess."),
            completion("I could not inspect the project, so its registry behavior is unresolved."),
          ],
          requests,
        ),
        classifier: fakeClassifier("project"),
        tools: [fakeReadTool([])],
        maxDiscoveryAttempts: 1,
      });

      const result = await quiet(() => agent.run("How does the tool registry work?", []));

      assertEqual(
        result.text,
        "I could not inspect the project, so its registry behavior is unresolved.",
      );
      assertEqual(requests.length, 3);
      assertEqual(requests[2]?.options?.tools, undefined);
    },
  },
];

function completion(text: string, toolCalls: ToolCall[] = []): Completion {
  return { text, toolCalls, usage: { inputTokens: 0, outputTokens: 0 } };
}

function readCall(path: string): ToolCall {
  return { id: `call-${path}`, name: "read_file", arguments: { path } };
}

function fakeChat(completions: Completion[], requests: ChatRequest[]): ChatProvider {
  let index = 0;
  return {
    complete: async (messages, options) => {
      requests.push({ messages: [...messages], options });
      const next = completions[index++];
      if (!next) throw new Error("Unexpected model call");
      return next;
    },
  };
}

function fakeClassifier(
  route: DiscoveryRoute,
  assessments: DiscoveryAssessment[] = [],
  contexts: ClassifierContext[] = [],
): ClassifierProvider {
  let assessmentIndex = 0;
  return {
    classify: async (context) => {
      contexts.push(context);
      if (context.questions.route) return classification(route);
      const assessment = assessments[assessmentIndex++];
      if (!assessment) throw new Error("Unexpected classifier assessment");
      return classification(route, assessment);
    },
  };
}

function classification(
  route: DiscoveryRoute,
  assessment?: DiscoveryAssessment,
): ClassificationResult {
  return {
    answers: {
      route: {
        type: "choice",
        choice: route,
        probabilities: {
          general: route === "general" ? 1 : 0,
          project: route === "project" ? 1 : 0,
          unclear: route === "unclear" ? 1 : 0,
        },
        confidence: 1,
      },
      ...(assessment
        ? {
            answerable: { type: "bool" as const, probability: assessment.answerable },
            grounded: { type: "bool" as const, probability: assessment.grounded },
            clarify: { type: "bool" as const, probability: assessment.clarify },
          }
        : {}),
    },
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

function fakeReadTool(
  reads: string[],
  read: (path: string) => string = (path) => `Contents of ${path}`,
): ToolDefinition {
  return {
    spec: {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a project file.",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    },
    execute: async (args) => {
      const path = String(args.path);
      reads.push(path);
      return read(path);
    },
  };
}

async function quiet<T>(run: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
  }
}
