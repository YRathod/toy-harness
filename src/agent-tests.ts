import { createAgent } from "./agent.js";
import type {
  DiscoveryAssessment,
  DiscoveryEvidence,
  DiscoveryRoute,
  PlanAssessment,
  TaskType,
} from "./discovery.js";
import { assertEqual, type TestCase } from "./harness.js";
import type { ToolDefinition } from "./tools.js";
import type {
  ChatMessage,
  ChatProvider,
  ClassificationResult,
  ClassifierAnswer,
  ClassifierContext,
  ClassifierProvider,
  CompleteOptions,
  Completion,
  TokenUsage,
  ToolCall,
} from "./types.js";

interface ChatRequest {
  messages: ChatMessage[];
  options?: CompleteOptions;
}

interface FakeClassifierOptions {
  route?: DiscoveryRoute;
  taskType?: TaskType;
  requiresImplementation?: boolean;
  requiresCurrentCode?: boolean;
  relevance?: number[];
  assessments?: DiscoveryAssessment[];
  planAssessments?: PlanAssessment[];
  contexts?: ClassifierContext[];
}

export const agentTests: TestCase[] = [
  {
    name: "general questions do not require project evidence",
    run: async () => {
      const requests: ChatRequest[] = [];
      const reads: string[] = [];
      const agent = createAgent({
        provider: fakeChat([completion("A Map stores key-value pairs.")], requests),
        classifier: fakeClassifier({ route: "general", requiresImplementation: false }),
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
            completion("", [call("read_file", { path: "src/tools.ts" })]),
            completion("The registry maps tool names to definitions."),
          ],
          requests,
        ),
        classifier: fakeClassifier({ contexts }),
        tools: [fakeReadTool(reads)],
      });
      const result = await quiet(() => agent.run("How does the tool registry work?", []));
      assertEqual(result.text, "The registry maps tool names to definitions.");
      assertEqual(reads.join(","), "src/tools.ts");
      assertEqual(requests.length, 3);
      const evidence = contexts[1]?.state.evidence as DiscoveryEvidence[];
      assertEqual(evidence[0]?.kind, "source");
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
            completion("", [call("read_file", { path: "package.json" })]),
            completion("The registry is the npm build script."),
            completion("", [call("read_file", { path: "src/agent.ts" })]),
            completion("The registry is a Map used for lookup and execution."),
          ],
          requests,
        ),
        classifier: fakeClassifier({
          assessments: [
            assessment({ evidenceRelevant: 0.2, candidateComplete: 0.2, grounded: 0.9 }),
            assessment(),
          ],
        }),
        tools: [fakeReadTool(reads)],
      });
      const result = await quiet(() => agent.run("How does the tool registry work?", []));
      assertEqual(result.text, "The registry is a Map used for lookup and execution.");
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
        classifier: fakeClassifier({ route: "unclear", requiresImplementation: false }),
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
      const reads: string[] = [];
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat([
          completion("", [call("read_file", { path: "missing.ts" })]),
          completion("I could not find the implementation."),
          completion("", [call("read_file", { path: "src/agent.ts" })]),
          completion("The implementation catches tool errors."),
        ]),
        classifier: fakeClassifier({ contexts }),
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
    name: "relevant evidence with user-only ambiguity produces clarification",
    run: async () => {
      const requests: ChatRequest[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "src/agent.ts" })]),
            completion("The registry probably works like a package registry."),
            completion("Do you mean the tool registry in src/agent.ts?"),
          ],
          requests,
        ),
        classifier: fakeClassifier({
          assessments: [
            assessment({ candidateComplete: 0.4, grounded: 0.8, clarify: 0.9 }),
          ],
        }),
        tools: [fakeReadTool([])],
      });
      const result = await quiet(() => agent.run("Explain the registry", []));
      assertEqual(result.text, "Do you mean the tool registry in src/agent.ts?");
      assertEqual(requests.length, 3);
      assertEqual(requests[2]?.options?.tools, undefined);
    },
  },
  {
    name: "candidate retries end with an honest bounded response",
    run: async () => {
      const requests: ChatRequest[] = [];
      const agent = createAgent({
        provider: fakeChat([completion("A generic guess."), completion("Another guess.")], requests),
        classifier: fakeClassifier({}),
        tools: [fakeReadTool([])],
        maxDiscoveryAttempts: 1,
      });
      const result = await quiet(() => agent.run("How does the registry work?", []));
      assertEqual(result.text.includes("could not establish a complete, grounded answer"), true);
      assertEqual(requests.length, 2);
    },
  },
  {
    name: "navigation alone cannot satisfy an implementation explanation",
    run: async () => {
      const searches: string[] = [];
      const reads: string[] = [];
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat([
          completion("", [call("search_files", { query: "registry", path: "src" })]),
          completion("The search result explains everything."),
          completion("", [call("read_file", { path: "src/agent.ts" })]),
          completion("The registry is a Map in src/agent.ts."),
        ]),
        classifier: fakeClassifier({ contexts }),
        tools: [
          fakeTool("search_files", async (args) => {
            searches.push(String(args.query));
            return "src/agent.ts:28: const registry = new Map(...)";
          }),
          fakeReadTool(reads),
        ],
      });
      const result = await quiet(() => agent.run("How does the registry work?", []));
      assertEqual(result.text, "The registry is a Map in src/agent.ts.");
      assertEqual(searches.join(","), "registry");
      assertEqual(reads.join(","), "src/agent.ts");
      assertEqual(contexts.length, 2);
    },
  },
  {
    name: "navigation evidence can answer a navigation-only project question",
    run: async () => {
      const reads: string[] = [];
      const agent = createAgent({
        provider: fakeChat([
          completion("", [call("list_files", { path: "src" })]),
          completion("src contains agent.ts and tools.ts."),
        ]),
        classifier: fakeClassifier({ requiresImplementation: false }),
        tools: [
          fakeTool("list_files", async () => "agent.ts\ntools.ts"),
          fakeReadTool(reads),
        ],
      });
      const result = await quiet(() => agent.run("Which files are directly inside src?", []));
      assertEqual(result.text, "src contains agent.ts and tools.ts.");
      assertEqual(reads.length, 0);
    },
  },
  {
    name: "duplicate discovery calls do not execute twice",
    run: async () => {
      let listings = 0;
      const agent = createAgent({
        provider: fakeChat([
          completion("", [call("list_files", { path: "src" })]),
          completion("", [call("list_files", { path: "src" })]),
          completion("", [call("read_file", { path: "src/agent.ts" })]),
          completion("The registry is a Map."),
        ]),
        classifier: fakeClassifier({}),
        tools: [
          fakeTool("list_files", async () => {
            listings += 1;
            return "agent.ts";
          }),
          fakeReadTool([]),
        ],
      });
      const result = await quiet(() => agent.run("How does the registry work?", []));
      assertEqual(result.text, "The registry is a Map.");
      assertEqual(listings, 1);
      assertEqual(
        result.messages.some(
          (message) => message.role === "tool" && message.content.includes("Duplicate discovery call"),
        ),
        true,
      );
    },
  },
  {
    name: "discovery step cap survives retry resets and duplicates",
    run: async () => {
      let listings = 0;
      const requests: ChatRequest[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("list_files", { path: "src" })]),
            completion("", [call("list_files", { path: "src" })]),
            completion("", [call("list_files", { path: "src" })]),
          ],
          requests,
        ),
        classifier: fakeClassifier({}),
        tools: [
          fakeTool("list_files", async () => {
            listings += 1;
            return "agent.ts";
          }),
        ],
        maxDiscoverySteps: 2,
      });
      const result = await quiet(() => agent.run("Explore src forever", []));
      assertEqual(result.text.includes("Discovery step limit reached"), true);
      assertEqual(listings, 1);
      assertEqual(requests.length, 3);
    },
  },
  {
    name: "accepted plan unlocks implementation and npm test completes a change",
    run: async () => {
      const requests: ChatRequest[] = [];
      const writes: string[] = [];
      const commands: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "src/tools.ts" })]),
            completion("", [planReady()]),
            completion("", [call("write_file", { path: "src/new.ts", content: "export {};" })]),
            completion("", [call("bash", { command: "npm test" })]),
            completion("Implemented and tested the change."),
          ],
          requests,
        ),
        classifier: fakeClassifier({ taskType: "change", relevance: [0.9] }),
        tools: [fakeReadTool([]), fakeWriteTool(writes), fakeBashTool(commands)],
      });
      const result = await quiet(() => agent.run("Add src/new.ts and test it", []));
      assertEqual(result.text, "Implemented and tested the change.");
      assertEqual(writes.length, 1);
      assertEqual(commands.join(","), "npm test");
      assertEqual(
        result.messages.filter(
          (message) => message.role === "system" && message.content.includes("plan_ready is enabled"),
        ).length,
        1,
      );
      assertEqual(toolNames(requests[0]).includes("write_file"), false);
      assertEqual(toolNames(requests[0]).includes("plan_ready"), false);
      assertEqual(toolNames(requests[1]).includes("write_file"), false);
      assertEqual(toolNames(requests[1]).includes("plan_ready"), true);
      assertEqual(toolNames(requests[2]).includes("write_file"), true);
    },
  },
  {
    name: "accepted plan switches from discovery to implementation provider",
    run: async () => {
      const discoveryRequests: ChatRequest[] = [];
      const implementationRequests: ChatRequest[] = [];
      const writes: string[] = [];
      const commands: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "src/tools.ts" })], {
              inputTokens: 100,
              outputTokens: 10,
            }),
            completion("", [planReady()], { inputTokens: 110, outputTokens: 20 }),
          ],
          discoveryRequests,
        ),
        implementationProvider: fakeChat(
          [
            completion("", [call("write_file", { path: "src/new.ts", content: "export {};" })], {
              inputTokens: 200,
              outputTokens: 30,
            }),
            completion("", [call("bash", { command: "npm test" })], {
              inputTokens: 210,
              outputTokens: 40,
            }),
            completion("Implemented and tested the change.", [], {
              inputTokens: 220,
              outputTokens: 50,
            }),
          ],
          implementationRequests,
        ),
        classifier: fakeClassifier({ taskType: "change", relevance: [0.9] }),
        tools: [fakeReadTool([]), fakeWriteTool(writes), fakeBashTool(commands)],
      });

      const result = await quiet(() => agent.run("Add src/new.ts and test it", []));

      assertEqual(result.text, "Implemented and tested the change.");
      assertEqual(discoveryRequests.length, 2);
      assertEqual(implementationRequests.length, 3);
      assertEqual(toolNames(discoveryRequests[1]).includes("plan_ready"), true);
      assertEqual(toolNames(implementationRequests[0]).includes("write_file"), true);
      assertEqual(commands.join(","), "npm test");
      assertEqual(
        result.telemetry?.modelTurns.map((turn) => turn.phase).join(","),
        "discover,discover,implement,implement,implement",
      );
      assertEqual(
        result.telemetry?.modelTurns.reduce((total, turn) => total + turn.inputTokens, 0),
        840,
      );
      assertEqual(
        result.telemetry?.modelTurns.reduce((total, turn) => total + turn.outputTokens, 0),
        150,
      );
      assertEqual(result.telemetry?.modelTurns[1]?.toolCalls.join(","), "plan_ready");
    },
  },
  {
    name: "discover rejects writes even when the model emits them",
    run: async () => {
      const requests: ChatRequest[] = [];
      const writes: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("write_file", { path: "src/bad.ts", content: "bad" })]),
            completion("", [call("read_file", { path: "src/tools.ts" })]),
            completion("", [planReady(["src/good.ts"])]),
            completion("", [call("write_file", { path: "src/good.ts", content: "good" })]),
            completion("", [call("bash", { command: "npm test" })]),
            completion("Implemented and tested."),
          ],
          requests,
        ),
        classifier: fakeClassifier({ taskType: "change", relevance: [0.9] }),
        tools: [fakeReadTool([]), fakeWriteTool(writes), fakeBashTool([])],
      });
      const result = await quiet(() => agent.run("Add src/good.ts", []));
      assertEqual(result.text, "Implemented and tested.");
      assertEqual(writes.join(","), "src/good.ts");
      assertEqual(
        result.messages.some(
          (message) => message.role === "tool" && message.content.includes("unavailable during discover"),
        ),
        true,
      );
      assertEqual(toolNames(requests[0]).includes("write_file"), false);
    },
  },
  {
    name: "a change cannot claim completion before mutation and verification",
    run: async () => {
      const writes: string[] = [];
      const commands: string[] = [];
      const agent = createAgent({
        provider: fakeChat([
          completion("", [call("read_file", { path: "src/tools.ts" })]),
          completion("The change is complete."),
          completion("", [planReady()]),
          completion("", [call("write_file", { path: "src/new.ts", content: "export {};" })]),
          completion("", [call("bash", { command: "npm test" })]),
          completion("Implemented and tested."),
        ]),
        classifier: fakeClassifier({ taskType: "change", relevance: [0.9] }),
        tools: [fakeReadTool([]), fakeWriteTool(writes), fakeBashTool(commands)],
      });
      const result = await quiet(() => agent.run("Add src/new.ts", []));
      assertEqual(result.text, "Implemented and tested.");
      assertEqual(writes.length, 1);
      assertEqual(commands.join(","), "npm test");
    },
  },
  {
    name: "a later mutation makes earlier verification stale",
    run: async () => {
      const writes: string[] = [];
      const commands: string[] = [];
      const agent = createAgent({
        provider: fakeChat([
          completion("", [call("read_file", { path: "src/tools.ts" })]),
          completion("", [planReady(["src/a.ts", "src/b.ts"])]),
          completion("", [call("write_file", { path: "src/a.ts", content: "a" })]),
          completion("", [call("bash", { command: "npm test" })]),
          completion("", [call("write_file", { path: "src/b.ts", content: "b" })]),
          completion("Both changes are fully tested."),
          completion("", [call("bash", { command: "npm test" })]),
          completion("Both changes are tested with the latest npm test."),
        ]),
        classifier: fakeClassifier({ taskType: "change", relevance: [0.9] }),
        tools: [fakeReadTool([]), fakeWriteTool(writes), fakeBashTool(commands)],
      });
      const result = await quiet(() => agent.run("Add two files and test them", []));
      assertEqual(result.text, "Both changes are tested with the latest npm test.");
      assertEqual(writes.length, 2);
      assertEqual(commands.join(","), "npm test,npm test");
    },
  },
  {
    name: "malformed tool output triggers correction without partial execution",
    run: async () => {
      const writes: string[] = [];
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat([
          malformedCompletion('<tool_call>{"name":"write_file","arguments":{"path":"src/bad.ts"}'),
          completion("", [call("read_file", { path: "src/agent.ts" })]),
          completion("The registry is a Map."),
        ]),
        classifier: fakeClassifier({ contexts }),
        tools: [fakeReadTool([]), fakeWriteTool(writes)],
      });
      const result = await quiet(() => agent.run("Explain the registry", []));
      assertEqual(result.text, "The registry is a Map.");
      assertEqual(writes.length, 0);
      assertEqual(contexts.length, 2);
      assertEqual(
        result.messages.some(
          (message) => message.role === "system" && message.content.includes("malformed tool call"),
        ),
        true,
      );
    },
  },
  {
    name: "candidate relevance flip cannot unlock implementation before required target reads",
    run: async () => {
      const requests: ChatRequest[] = [];
      const reads: string[] = [];
      const writes: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "temp/bug1.txt" })]),
            completion("I read src/discovery.ts and can implement the change."),
          ],
          requests,
        ),
        classifier: fakeClassifier({
          taskType: "change",
          relevance: [0.554, 0.9],
          assessments: [
            assessment({
              evidenceRelevant: 0.843,
              candidateComplete: 0.18,
              grounded: 0.832,
              clarify: 0.173,
            }),
          ],
        }),
        tools: [
          fakeReadTool(reads, () => "Update src/discovery.ts with the requested change."),
          fakeWriteTool(writes),
        ],
        maxDiscoveryAttempts: 0,
      });
      const result = await quiet(() =>
        agent.run("read temp/bug1.txt file and implement change request from this file", []),
      );
      assertEqual(reads.join(","), "temp/bug1.txt");
      assertEqual(writes.length, 0);
      assertEqual(requests.length, 2);
      assertEqual(toolNames(requests[1]).includes("write_file"), false);
      assertEqual(toolNames(requests[1]).includes("plan_ready"), false);
      assertEqual(result.text.includes("Candidate retry limit reached"), true);
      assertEqual(
        result.messages.some(
          (message) =>
            message.role === "system" &&
            message.content.includes("Discovery is incomplete") &&
            message.content.includes("src/discovery.ts"),
        ),
        true,
      );
    },
  },
  {
    name: "plan_ready waits for every normalized required target",
    run: async () => {
      const requests: ChatRequest[] = [];
      const reads: string[] = [];
      const writes: string[] = [];
      const commands: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "temp/bug1.txt" })]),
            completion("", [call("read_file", { path: "./src/discovery.ts" })]),
            completion("", [call("read_file", { path: "src/agent.ts" })]),
            completion("", [planReady(["src/discovery.ts", "src/agent.ts"])]),
            completion("", [
              call("write_file", { path: "src/discovery.ts", content: "updated" }),
            ]),
            completion("", [call("bash", { command: "npm test" })]),
            completion("Implemented and tested."),
          ],
          requests,
        ),
        classifier: fakeClassifier({
          taskType: "change",
          relevance: [0.9, 0.9, 0.9],
        }),
        tools: [
          fakeReadTool(reads, (path) =>
            path === "temp/bug1.txt"
              ? "Update src/discovery.ts and src/agent.ts with the requested change."
              : "Current implementation",
          ),
          fakeWriteTool(writes),
          fakeBashTool(commands),
        ],
      });
      const result = await quiet(() =>
        agent.run("read temp/bug1.txt file and implement change request from this file", []),
      );
      assertEqual(result.text, "Implemented and tested.");
      assertEqual(reads.join(","), "temp/bug1.txt,./src/discovery.ts,src/agent.ts");
      assertEqual(writes.length, 1);
      assertEqual(commands.join(","), "npm test");
      assertEqual(toolNames(requests[1]).includes("write_file"), false);
      assertEqual(toolNames(requests[1]).includes("plan_ready"), false);
      assertEqual(toolNames(requests[2]).includes("write_file"), false);
      assertEqual(toolNames(requests[2]).includes("plan_ready"), false);
      assertEqual(toolNames(requests[3]).includes("write_file"), false);
      assertEqual(toolNames(requests[3]).includes("plan_ready"), true);
      assertEqual(toolNames(requests[4]).includes("write_file"), true);
    },
  },
  {
    name: "plan_ready assesses the structured plan only on the explicit signal",
    run: async () => {
      const requests: ChatRequest[] = [];
      const writes: string[] = [];
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "temp/bug1.txt" })]),
            completion("", [call("read_file", { path: "src/discovery.ts" })]),
            completion("", [planReady(["src/discovery.ts"])]),
            completion("", [
              call("write_file", { path: "src/discovery.ts", content: "updated" }),
            ]),
            completion("", [call("bash", { command: "npm test" })]),
            completion("Implemented and tested."),
          ],
          requests,
        ),
        classifier: fakeClassifier({ taskType: "change", contexts }),
        tools: [
          fakeReadTool([], (path) =>
            path === "temp/bug1.txt"
              ? 'type TaskType = "explain" | "plan" | "change"; interface RoutingDecision { route: DiscoveryRoute; } Update src/discovery.ts.'
              : "async route(question: string): Promise<RoutingDecision> { return currentImplementation; }",
          ),
          fakeWriteTool(writes),
          fakeBashTool([]),
        ],
      });
      const result = await quiet(() =>
        agent.run("read temp/bug1.txt file and implement change request from this file", []),
      );
      assertEqual(result.text, "Implemented and tested.");
      assertEqual(writes.length, 1);
      assertEqual(toolNames(requests[2]).includes("write_file"), false);
      assertEqual(toolNames(requests[2]).includes("plan_ready"), true);
      assertEqual(toolNames(requests[3]).includes("write_file"), true);
      assertEqual(
        requests[1].messages.some(
          (message) =>
            message.role === "system" &&
            message.content.includes("Discovery scope: src/discovery.ts") &&
            message.content.includes("TaskType") &&
            message.content.includes("RoutingDecision"),
        ),
        true,
      );
      assertEqual(
        requests[2].messages.some(
          (message) =>
            message.role === "system" &&
            message.content.includes("Scope: src/discovery.ts") &&
            message.content.includes("route()") &&
            message.content.includes("avoid broad searches"),
        ),
        true,
      );
      const planContext = contexts.find((context) => context.questions.plan_complete);
      assertEqual(String(planContext?.state.implementationPlan).includes("src/discovery.ts"), true);
      assertEqual(String(planContext?.state.implementationPlan).includes("checks"), true);
      assertEqual(String(planContext?.state.implementationPlan).includes("verification"), false);
      assertEqual(planContext?.state.candidateAnswer, undefined);
      assertEqual(
        contexts.some(
          (context) => context.questions.evidence_relevant && !context.questions.candidate_complete,
        ),
        false,
      );
    },
  },
  {
    name: "implementation targets referenced directly by the request require successful reads",
    run: async () => {
      const requests: ChatRequest[] = [];
      const writes: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "src/agent.ts" })]),
            completion("The change can now be implemented."),
          ],
          requests,
        ),
        classifier: fakeClassifier({
          taskType: "change",
          relevance: [0.9, 0.9],
        }),
        tools: [fakeReadTool([]), fakeWriteTool(writes)],
        maxDiscoveryAttempts: 0,
      });
      await quiet(() => agent.run("Fix src/discovery.ts", []));
      assertEqual(writes.length, 0);
      assertEqual(requests.length, 2);
      assertEqual(toolNames(requests[1]).includes("write_file"), false);
    },
  },
  {
    name: "failed required target reads do not satisfy transition coverage",
    run: async () => {
      const requests: ChatRequest[] = [];
      const reads: string[] = [];
      const writes: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "temp/bug1.txt" })]),
            completion("", [call("read_file", { path: "src/discovery.ts" })]),
            completion("The target was read and the change is ready."),
          ],
          requests,
        ),
        classifier: fakeClassifier({
          taskType: "change",
          relevance: [0.9, 0.9],
        }),
        tools: [
          fakeReadTool(reads, (path) => {
            if (path === "src/discovery.ts") throw new Error("File not found");
            return "Update src/discovery.ts.";
          }),
          fakeWriteTool(writes),
        ],
        maxDiscoveryAttempts: 0,
      });
      const result = await quiet(() =>
        agent.run("read temp/bug1.txt file and implement change request from this file", []),
      );
      assertEqual(reads.join(","), "temp/bug1.txt,src/discovery.ts");
      assertEqual(writes.length, 0);
      assertEqual(requests.length, 3);
      assertEqual(toolNames(requests[2]).includes("write_file"), false);
      assertEqual(result.text.includes("Candidate retry limit reached"), true);
    },
  },
  {
    name: "plan_ready emitted before source evidence is rejected without classification",
    run: async () => {
      const requests: ChatRequest[] = [];
      const contexts: ClassifierContext[] = [];
      const writes: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [completion("", [planReady()]), completion("I need to inspect the project first.")],
          requests,
        ),
        classifier: fakeClassifier({ taskType: "change", contexts }),
        tools: [fakeReadTool([]), fakeWriteTool(writes)],
        maxDiscoveryAttempts: 0,
      });
      await quiet(() => agent.run("Add src/new.ts", []));
      assertEqual(toolNames(requests[0]).includes("plan_ready"), false);
      assertEqual(writes.length, 0);
      assertEqual(contexts.some((context) => context.questions.plan_complete), false);
      assertEqual(
        requests[1].messages.some(
          (message) =>
            message.role === "tool" && message.content.includes("Read relevant source evidence"),
        ),
        true,
      );
    },
  },
  {
    name: "plan_ready rejects unread targets without invoking plan classification",
    run: async () => {
      const requests: ChatRequest[] = [];
      const contexts: ClassifierContext[] = [];
      const writes: string[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "temp/bug1.txt" })]),
            completion("", [planReady(["src/discovery.ts"])]),
            completion("I could not complete the discovery."),
          ],
          requests,
        ),
        classifier: fakeClassifier({ taskType: "change", contexts }),
        tools: [
          fakeReadTool([], () => "Update src/discovery.ts."),
          fakeWriteTool(writes),
        ],
        maxDiscoveryAttempts: 0,
      });
      await quiet(() =>
        agent.run("read temp/bug1.txt file and implement change request from this file", []),
      );
      assertEqual(writes.length, 0);
      assertEqual(requests.length, 3);
      assertEqual(toolNames(requests[1]).includes("plan_ready"), false);
      assertEqual(contexts.some((context) => context.questions.plan_complete), false);
      assertEqual(
        requests[1].messages.some(
          (message) =>
            message.role === "system" && message.content.includes("src/discovery.ts"),
        ),
        true,
      );
    },
  },
  {
    name: "accepted no-op plan exits without implementation or false verification claims",
    run: async () => {
      const requests: ChatRequest[] = [];
      const writes: string[] = [];
      const commands: string[] = [];
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "src/discovery.ts" })]),
            completion("", [
              call("plan_ready", { changes: [], checks: ["npm run build"] }),
            ]),
          ],
          requests,
        ),
        classifier: fakeClassifier({ taskType: "change", contexts }),
        tools: [fakeReadTool([]), fakeWriteTool(writes), fakeBashTool(commands)],
      });

      const result = await quiet(() => agent.run("Fix src/discovery.ts", []));

      assertEqual(result.text.includes("No changes needed"), true);
      assertEqual(result.text.includes("Suggested checks (not run)"), true);
      assertEqual(result.text.includes("npm run build"), true);
      assertEqual(result.blockedReason, undefined);
      assertEqual(requests.length, 2);
      assertEqual(writes.length, 0);
      assertEqual(commands.length, 0);
      assertEqual(contexts.length, 2);
      assertEqual(
        requests[1].messages.some(
          (message) => message.role === "system" && message.content.includes("changes: []"),
        ),
        true,
      );
      assertEqual(
        JSON.stringify(contexts[1]?.questions).includes("already implemented"),
        true,
      );
    },
  },
  {
    name: "rejected plan requires revision before implementation",
    run: async () => {
      const requests: ChatRequest[] = [];
      const writes: string[] = [];
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat(
          [
            completion("", [call("read_file", { path: "src/discovery.ts" })]),
            completion("", [planReady(["src/discovery.ts"])]),
            completion("", [planReady(["src/discovery.ts"])]),
            completion("", [
              call("write_file", { path: "src/discovery.ts", content: "updated" }),
            ]),
            completion("", [call("bash", { command: "npm test" })]),
            completion("Implemented and tested."),
          ],
          requests,
        ),
        classifier: fakeClassifier({
          taskType: "change",
          planAssessments: [{ planComplete: 0.2, grounded: 0.95 }],
          contexts,
        }),
        tools: [fakeReadTool([]), fakeWriteTool(writes), fakeBashTool([])],
      });
      const result = await quiet(() => agent.run("Fix src/discovery.ts", []));
      assertEqual(result.text, "Implemented and tested.");
      assertEqual(writes.length, 1);
      assertEqual(contexts.filter((context) => context.questions.plan_complete).length, 2);
      assertEqual(toolNames(requests[2]).includes("plan_ready"), true);
      assertEqual(toolNames(requests[2]).includes("write_file"), false);
      assertEqual(toolNames(requests[3]).includes("write_file"), true);
      assertEqual(
        result.messages.some(
          (message) => message.role === "tool" && message.content.includes("Plan not ready"),
        ),
        true,
      );
    },
  },
  {
    name: "plan_ready rejects batched calls without executing mutations",
    run: async () => {
      const writes: string[] = [];
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat([
          completion("", [call("read_file", { path: "src/tools.ts" })]),
          completion("", [
            planReady(),
            call("write_file", { path: "src/bad.ts", content: "bad" }),
          ]),
          completion("", [planReady()]),
          completion("", [call("write_file", { path: "src/good.ts", content: "good" })]),
          completion("", [call("bash", { command: "npm test" })]),
          completion("Implemented and tested."),
        ]),
        classifier: fakeClassifier({ taskType: "change", contexts }),
        tools: [fakeReadTool([]), fakeWriteTool(writes), fakeBashTool([])],
      });
      const result = await quiet(() => agent.run("Add src/good.ts", []));
      assertEqual(result.text, "Implemented and tested.");
      assertEqual(writes.join(","), "src/good.ts");
      assertEqual(contexts.filter((context) => context.questions.plan_complete).length, 1);
      assertEqual(
        result.messages.some(
          (message) =>
            message.role === "tool" && message.content.includes("must be the only tool call"),
        ),
        true,
      );
    },
  },
  {
    name: "ranged source evidence preserves path and actual line metadata",
    run: async () => {
      const contexts: ClassifierContext[] = [];
      const agent = createAgent({
        provider: fakeChat([
          completion("", [
            call("read_file", { path: "./src/agent.ts", startLine: 187, lineCount: 15 }),
          ]),
          completion("The registry looks up and executes tool definitions."),
        ]),
        classifier: fakeClassifier({ contexts }),
        tools: [
          fakeReadTool([], () =>
            [
              "src/agent.ts:187-201",
              "187: const definition = registry.get(call.name);",
              "189: result = await definition.execute(call.arguments);",
              "201: });",
            ].join("\n"),
          ),
        ],
      });
      await quiet(() => agent.run("Explain registry execution in src/agent.ts", []));
      const evidence = contexts[1]?.state.evidence as DiscoveryEvidence[];
      assertEqual(evidence[0]?.target, "src/agent.ts");
      assertEqual(evidence[0]?.startLine, 187);
      assertEqual(evidence[0]?.endLine, 201);
      assertEqual(evidence[0]?.outcome, "success");
      assertEqual(evidence[0]?.excerpt.includes("definition.execute"), true);
    },
  },
  {
    name: "failed verification preserves tail output without counting as verification",
    run: async () => {
      const contexts: ClassifierContext[] = [];
      const writes: string[] = [];
      const agent = createAgent({
        provider: fakeChat([
          completion("", [call("read_file", { path: "src/tools.ts" })]),
          completion("", [planReady()]),
          completion("", [call("write_file", { path: "src/new.ts", content: "export {};" })]),
          completion("", [call("bash", { command: "npm test" })]),
          completion("Tests passed."),
        ]),
        classifier: fakeClassifier({ taskType: "change", relevance: [0.9], contexts }),
        tools: [
          fakeReadTool([]),
          fakeWriteTool(writes),
          fakeTool("bash", async () => {
            throw new Error(`${"x".repeat(2_500)}\nFINAL_FAILURE`);
          }),
        ],
        maxDiscoveryAttempts: 0,
      });
      const result = await quiet(() => agent.run("Add src/new.ts and test it", []));
      const evidence = contexts[2]?.state.evidence as DiscoveryEvidence[];
      const failure = evidence.find((item) => item.outcome === "error");
      assertEqual(writes.length, 1);
      assertEqual(failure?.kind, "execution");
      assertEqual(failure?.excerpt.endsWith("FINAL_FAILURE"), true);
      assertEqual((failure?.excerpt.length ?? 0) <= 2_000, true);
      assertEqual(evidence.some((item) => item.kind === "verification"), false);
      assertEqual(result.text.includes("missing or stale"), true);
    },
  },
  {
    name: "classifier evidence selection preserves required targets within its total budget",
    run: async () => {
      const contexts: ClassifierContext[] = [];
      const paths = [
        ...Array.from({ length: 8 }, (_, index) => `src/other${index}.ts`),
        "src/target.ts",
        "src/other8.ts",
        "src/other9.ts",
      ];
      const agent = createAgent({
        provider: fakeChat([
          ...paths.map((path) => completion("", [call("read_file", { path })])),
          completion("Inspection complete."),
        ]),
        classifier: fakeClassifier({ contexts }),
        tools: [fakeReadTool([], () => "x".repeat(2_000))],
        maxDiscoverySteps: 20,
      });
      await quiet(() => agent.run("Explain src/target.ts", []));
      const evidence = contexts[1]?.state.evidence as DiscoveryEvidence[];
      assertEqual(evidence.length, 8);
      assertEqual(
        evidence.reduce((total, item) => total + item.excerpt.length, 0),
        16_000,
      );
      assertEqual(evidence.some((item) => item.target === "src/target.ts"), true);
      assertEqual(evidence.some((item) => item.target === "src/other7.ts"), false);
    },
  },
  {
    name: "agent forwards custom relevanceQuestion override to classifier",
    run: async () => {
      const contexts: ClassifierContext[] = [];
      const customRelevance = {
        type: "bool" as const,
        instructions: "Custom relevance check.",
        criteria: {
          true: "Target source file was read.",
          false: "Only spec or snippet was read.",
        },
      };
      const agent = createAgent({
        provider: fakeChat([
          completion("", [call("read_file", { path: "src/discovery.ts" })]),
          completion("Done inspecting src/discovery.ts."),
        ]),
        classifier: fakeClassifier({ contexts }),
        tools: [fakeReadTool([])],
        relevanceQuestion: customRelevance,
      });
      await quiet(() => agent.run("Explain src/discovery.ts", []));
      const assessContext = contexts[1];
      const question = assessContext?.questions.evidence_relevant;
      if (question?.type !== "bool") throw new Error("Expected bool evidence_relevant question");
      assertEqual(question.instructions, customRelevance.instructions);
      assertEqual(question.criteria.true, customRelevance.criteria.true);
      assertEqual(question.criteria.false, customRelevance.criteria.false);
    },
  },
];

function completion(
  text: string,
  toolCalls: ToolCall[] = [],
  usage: TokenUsage = { inputTokens: 0, outputTokens: 0 },
): Completion {
  return { text, toolCalls, usage };
}

function malformedCompletion(rawText: string): Completion {
  return {
    text: "",
    toolCalls: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    malformed: { message: "Unclosed tool call", rawText },
  };
}

function call(name: string, args: ToolCall["arguments"]): ToolCall {
  return { id: `call-${name}-${JSON.stringify(args)}`, name, arguments: args };
}

function planReady(files: string[] = ["src/new.ts"]): ToolCall {
  return call("plan_ready", {
    changes: files.map((file) => ({ file, work: [`Update ${file} as requested`] })),
    checks: ["npm test"],
  });
}

function fakeChat(completions: Completion[], requests: ChatRequest[] = []): ChatProvider {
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

function fakeClassifier(options: FakeClassifierOptions): ClassifierProvider {
  const route = options.route ?? "project";
  const taskType = options.taskType ?? "explain";
  const requiresImplementation = options.requiresImplementation ?? true;
  const requiresCurrentCode = options.requiresCurrentCode ?? false;
  const assessments = options.assessments ?? [];
  const planAssessments = options.planAssessments ?? [];
  const relevance = options.relevance ?? [];
  const contexts = options.contexts ?? [];
  let assessmentIndex = 0;
  let planAssessmentIndex = 0;
  let relevanceIndex = 0;
  return {
    classify: async (context) => {
      contexts.push(context);
      if (context.questions.route) {
        return classification({
          route: {
            type: "choice",
            choice: route,
            probabilities: { [route]: 1 },
            confidence: 1,
          },
          taskType: {
            type: "choice",
            choice: taskType,
            probabilities: { [taskType]: 1 },
            confidence: 1,
          },
          requiresImplementation: bool(requiresImplementation ? 1 : 0),
          requiresCurrentCode: bool(requiresCurrentCode ? 1 : 0),
        });
      }
      if (context.questions.plan_complete) {
        const value = planAssessments[planAssessmentIndex++] ?? {
          planComplete: 0.95,
          grounded: 0.95,
        };
        return classification({
          plan_complete: bool(value.planComplete),
          grounded: bool(value.grounded),
        });
      }
      if (context.questions.evidence_relevant && !context.questions.candidate_complete) {
        const probability = relevance[relevanceIndex++];
        if (probability === undefined) throw new Error("Unexpected evidence assessment");
        return classification({ evidence_relevant: bool(probability) });
      }
      const value = assessments[assessmentIndex++] ?? assessment();
      return classification({
        evidence_relevant: bool(value.evidenceRelevant),
        candidate_complete: bool(value.candidateComplete),
        grounded: bool(value.grounded),
        clarify: bool(value.clarify),
      });
    },
  };
}

function assessment(overrides: Partial<DiscoveryAssessment> = {}): DiscoveryAssessment {
  return {
    evidenceRelevant: 0.95,
    candidateComplete: 0.95,
    grounded: 0.95,
    clarify: 0.05,
    ...overrides,
  };
}

function bool(probability: number): ClassifierAnswer {
  return { type: "bool", probability };
}

function classification(answers: Record<string, ClassifierAnswer>): ClassificationResult {
  return { answers, usage: { inputTokens: 0, outputTokens: 0 } };
}

function fakeTool(
  name: string,
  execute: (args: ToolCall["arguments"]) => Promise<string>,
): ToolDefinition {
  return {
    spec: {
      type: "function",
      function: {
        name,
        description: `Fake ${name}`,
        parameters: { type: "object", properties: {} },
      },
    },
    execute,
  };
}

function fakeReadTool(
  reads: string[],
  read: (path: string) => string = (path) => `Contents of ${path}`,
): ToolDefinition {
  return fakeTool("read_file", async (args) => {
    const path = String(args.path);
    reads.push(path);
    return read(path);
  });
}

function fakeWriteTool(writes: string[]): ToolDefinition {
  return fakeTool("write_file", async (args) => {
    const path = String(args.path);
    writes.push(path);
    return `Wrote ${path}`;
  });
}

function fakeBashTool(commands: string[]): ToolDefinition {
  return fakeTool("bash", async (args) => {
    const command = String(args.command);
    commands.push(command);
    return "Tests passed";
  });
}

function toolNames(request: ChatRequest | undefined): string[] {
  return request?.options?.tools?.map((spec) => spec.function.name) ?? [];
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
