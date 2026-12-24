import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertEqual, type TestCase } from "./harness.js";
import { createCodingTools, type ToolDefinition } from "./tools.js";

export const toolTests: TestCase[] = [
  {
    name: "read_file returns an exact numbered line range",
    run: () =>
      withReadTool(async (root, read) => {
        const content = Array.from({ length: 4 }, (_, index) => `line ${index + 1}`).join("\n");
        await writeFixture(root, "src/range.ts", content);
        const result = await read.execute({ path: "src/range.ts", startLine: 3, lineCount: 2 });
        assertEqual(result, "src/range.ts:3-4\n3: line 3\n4: line 4");
      }),
  },
  {
    name: "read_file preserves whole-file reads by default",
    run: () =>
      withReadTool(async (root, read) => {
        await writeFixture(root, "src/whole.ts", "first\nsecond\n");
        assertEqual(await read.execute({ path: "src/whole.ts" }), "first\nsecond\n");
      }),
  },
  {
    name: "read_file truncates at complete lines within its output limit",
    run: () =>
      withReadTool(async (root, read) => {
        const content = Array.from({ length: 200 }, (_, index) =>
          `${index + 1}: ${"x".repeat(100)}`,
        ).join("\n");
        await writeFixture(root, "src/large-read.ts", content);
        const result = await read.execute({
          path: "src/large-read.ts",
          startLine: 1,
          lineCount: 200,
        });
        const lines = result.split("\n");
        const lastSourceLine = lines.at(-2) ?? "";
        const endLine = Number(lastSourceLine.split(":", 1)[0]);
        assertEqual(result.length <= 12_000, true);
        assertEqual(lines.at(-1), "... Truncated: read output limit reached ...");
        assertEqual(lines[0], `src/large-read.ts:1-${endLine}`);
        assertEqual(Number.isInteger(endLine) && endLine > 0 && endLine < 200, true);
      }),
  },
  {
    name: "read_file rejects invalid ranges",
    run: () =>
      withReadTool(async (root, read) => {
        await writeFixture(root, "src/range.ts", "one\ntwo\n");
        const errors: string[] = [];
        for (const args of [
          { path: "src/range.ts", startLine: 0 },
          { path: "src/range.ts", lineCount: 201 },
          { path: "src/range.ts", startLine: 4 },
        ]) {
          try {
            await read.execute(args);
          } catch (error: unknown) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
        }
        assertEqual(errors.length, 3);
        assertEqual(errors[0], "startLine must be an integer between 1 and 9007199254740991");
        assertEqual(errors[1], "lineCount must be an integer between 1 and 200");
        assertEqual(errors[2], "startLine must be between 1 and 3");
      }),
  },
  {
    name: "search_files matches literal text case-insensitively in sorted order",
    run: () =>
      withSearchTool(async (root, search) => {
        await writeFixture(root, "src/z.ts", "registry(\nRegistry.\n");
        await writeFixture(root, "src/a.ts", "Registry(\n");

        const result = await search.execute({ query: "registry(", path: "src" });

        assertEqual(result, "src/a.ts:1: Registry(\nsrc/z.ts:1: registry(");
      }),
  },
  {
    name: "search_files reports no matches",
    run: () =>
      withSearchTool(async (root, search) => {
        await writeFixture(root, "src/a.ts", "const value = 1;\n");
        assertEqual(await search.execute({ query: "absent" }), "No matches found");
      }),
  },
  {
    name: "search_files skips generated directories, secrets, and binary files",
    run: () =>
      withSearchTool(async (root, search) => {
        const excluded = [
          "node_modules/hidden.ts",
          "dist/hidden.ts",
          "backup/hidden.ts",
          "run/hidden.ts",
          ".git/hidden.ts",
          "%LocalAppData%/hidden.ts",
          "src/.env",
          "src/.env.local",
          "src/auth.json",
          "src/credentials.json",
          "src/secrets.json",
          "src/sarvam-key.txt",
          "src/private.key",
          "src/private.pem",
          "src/certificate.pfx",
          "src/certificate.p12",
          "src/id_rsa",
          "src/id_ed25519",
        ];
        for (const path of excluded) await writeFixture(root, path, "registry hidden\n");
        await writeFixture(root, "src/binary.ts", "registry\0binary\n");
        await writeFixture(root, "src/visible.ts", "registry visible\n");

        const result = await search.execute({ query: "registry" });

        assertEqual(result, "src/visible.ts:1: registry visible");
      }),
  },
  {
    name: "search_files rejects paths outside the project root",
    run: () =>
      withSearchTool(async (_root, search) => {
        let message = "";
        try {
          await search.execute({ query: "registry", path: ".." });
        } catch (error: unknown) {
          message = error instanceof Error ? error.message : String(error);
        }
        assertEqual(message, "Path must stay inside the project root");
      }),
  },
  {
    name: "search_files truncates after 50 matches",
    run: () =>
      withSearchTool(async (root, search) => {
        const content = Array.from({ length: 55 }, (_, index) => `registry ${index}`).join("\n");
        await writeFixture(root, "src/many.ts", content);

        const result = await search.execute({ query: "registry", path: "src" });
        const lines = result.split("\n");

        assertEqual(lines.length, 51);
        assertEqual(lines[0], "src/many.ts:1: registry 0");
        assertEqual(lines[49], "src/many.ts:50: registry 49");
        assertEqual(lines[50], "... Truncated: search output limit reached ...");
      }),
  },
  {
    name: "search_files enforces the 12000-character output limit",
    run: () =>
      withSearchTool(async (root, search) => {
        const line = `registry ${"x".repeat(2_000)}`;
        await writeFixture(root, "src/large.ts", Array.from({ length: 10 }, () => line).join("\n"));

        const result = await search.execute({ query: "registry", path: "src" });

        assertEqual(result.length <= 12_000, true);
        assertEqual(result.includes("... Truncated: search output limit reached ..."), true);
      }),
  },
];

async function withReadTool(
  run: (root: string, read: ToolDefinition) => Promise<void>,
): Promise<void> {
  return withTool("read_file", run);
}

async function withSearchTool(
  run: (root: string, search: ToolDefinition) => Promise<void>,
): Promise<void> {
  return withTool("search_files", run);
}

async function withTool(
  name: string,
  run: (root: string, tool: ToolDefinition) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(process.cwd(), ".tools-test-"));
  try {
    const definition = createCodingTools(root).find(
      (candidate) => candidate.spec.function.name === name,
    );
    if (!definition) throw new Error(`${name} is not registered`);
    await run(root, definition);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeFixture(root: string, path: string, content: string): Promise<void> {
  const target = join(root, ...path.split("/"));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}
