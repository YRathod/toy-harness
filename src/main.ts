import { agentTests } from "./agent-tests.js";
import { assertEqual, runTests, type TestCase } from "./harness.js";
import { promptTests } from "./prompt-tests.js";
import { providerTests } from "./provider-tests.js";
import { runAnalysisTests } from "./run-analysis-tests.js";
import { runLogTests } from "./run-log-tests.js";
import { sarvamChatProviderTests } from "./sarvam-chat-provider-tests.js";
import { SarvamProvider } from "./sarvam-provider.js";
import { toolTests } from "./tools-tests.js";
import type { ClassifierContext } from "./types.js";

const classifierContext: ClassifierContext = {
  state: { question: "How does the tool registry work?", evidence: [] },
  questions: {
    route: {
      type: "choice",
      instructions: "Choose the information needed to answer.",
      criteria: {
        general: "A general programming answer is sufficient.",
        project: "Project evidence is required.",
        unclear: "The request needs clarification.",
      },
    },
    answerable: {
      type: "bool",
      instructions: "Decide whether the evidence answers the question.",
      criteria: {
        true: "The evidence is sufficient.",
        false: "More evidence or clarification is needed.",
      },
    },
  },
};

function add(a: number, b: number): number {
  return a + b;
}

const tests: TestCase[] = [
  ...agentTests,
  ...toolTests,
  ...providerTests,
  ...runAnalysisTests,
  ...runLogTests,
  ...sarvamChatProviderTests,
  ...promptTests,
  {
    name: "adds two positive numbers",
    run: () => {
      assertEqual(add(2, 3), 5);
    },
  },
  {
    name: "adds two negative numbers",
    run: () => {
      assertEqual(add(-2, -3), -5);
    },
  },
  {
    name: "Sarvam maps and parses classifier requests",
    run: async () => {
      let requestUrl: string | undefined;
      let requestHeaders: Headers | undefined;
      let requestBody: {
        model?: unknown;
        questions?: Record<string, { type?: unknown }>;
      } | undefined;
      const fetchMock: typeof fetch = async (input, init) => {
        requestUrl = String(input);
        requestHeaders = new Headers(init?.headers);
        requestBody = JSON.parse(String(init?.body)) as typeof requestBody;
        return new Response(
          JSON.stringify({
            answers: {
              route: {
                type: "choice",
                choice: "project",
                probabilities: { general: 0.05, project: 0.9, unclear: 0.05 },
                confidence: 0.8,
              },
              answerable: { type: "noul", noul: 0.25 },
            },
            usage: { input_tokens: 42, output_tokens: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };
      const provider = new SarvamProvider({
        apiKey: "test-key",
        baseUrl: "https://api.sarvam.ai/v2/",
        fetch: fetchMock,
      });

      const result = await provider.classify(classifierContext);

      assertEqual(requestUrl, "https://api.sarvam.ai/v2/systemone");
      assertEqual(requestHeaders?.get("api-subscription-key"), "test-key");
      assertEqual(requestBody?.model, "sarvam-prism");
      assertEqual(requestBody?.questions?.route?.type, "choice");
      assertEqual(requestBody?.questions?.answerable?.type, "noul");
      const route = result.answers.route;
      if (route?.type !== "choice") throw new Error("Expected a choice answer");
      assertEqual(route.choice, "project");
      assertEqual(route.confidence, 0.8);
      const answerable = result.answers.answerable;
      if (answerable?.type !== "bool") throw new Error("Expected a bool answer");
      assertEqual(answerable.probability, 0.25);
      assertEqual(result.usage.inputTokens, 42);
      assertEqual(result.usage.outputTokens, 0);
    },
  },
  {
    name: "Sarvam rejects a missing API key before making a request",
    run: async () => {
      let called = false;
      const provider = new SarvamProvider({
        apiKey: "",
        fetch: async () => {
          called = true;
          return new Response();
        },
      });
      let message = "";
      try {
        await provider.classify(classifierContext);
      } catch (error: unknown) {
        message = error instanceof Error ? error.message : String(error);
      }
      assertEqual(message, "Set SARVAM_API_KEY before using SarvamProvider");
      assertEqual(called, false);
    },
  },
];

await runTests(tests);
