import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertEqual, type TestCase } from "./harness.js";
import { expandPrompt } from "./prompt.js";

export const promptTests: TestCase[] = [
  {
    name: "expandPrompt includes the complete file and surrounding instruction",
    run: () =>
      withPromptRoot(async (root) => {
        const content = "First line\nSecond line\n@not-expanded-recursively";
        await writePromptFixture(root, "docs/spec.md", content);

        const result = await expandPrompt("Implement @docs/spec.md and run npm test.", root);

        assertEqual(result.text, `Implement ${content} and run npm test.`);
        assertEqual(result.expansions.length, 1);
        assertEqual(result.expansions[0]?.path, "docs/spec.md");
        assertEqual(result.expansions[0]?.characters, content.length);
      }),
  },
  {
    name: "expandPrompt rejects paths outside the project",
    run: () =>
      withPromptRoot(async (root) => {
        const message = await promptError("Read @../outside.md", root);
        assertEqual(message, "Prompt file must stay inside the project root");
      }),
  },
  {
    name: "expandPrompt rejects sensitive files before reading them",
    run: () =>
      withPromptRoot(async (root) => {
        const message = await promptError("Read @.env", root);
        assertEqual(message, "Prompt file is sensitive: .env");
      }),
  },
  {
    name: "expandPrompt reports a missing file",
    run: () =>
      withPromptRoot(async (root) => {
        const message = await promptError("Read @missing.md", root);
        assertEqual(message.includes("ENOENT"), true);
      }),
  },
];

async function withPromptRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(process.cwd(), ".prompt-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writePromptFixture(root: string, path: string, content: string): Promise<void> {
  const target = join(root, ...path.split("/"));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}

async function promptError(prompt: string, root: string): Promise<string> {
  try {
    await expandPrompt(prompt, root);
    return "";
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}
