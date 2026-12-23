import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertEqual, type TestCase } from "./harness.js";
import { createCodingTools, type ToolDefinition } from "./tools.js";

export const toolTests: TestCase[] = [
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

async function withSearchTool(
  run: (root: string, search: ToolDefinition) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(process.cwd(), ".tools-test-"));
  try {
    const search = createCodingTools(root).find(
      (definition) => definition.spec.function.name === "search_files",
    );
    if (!search) throw new Error("search_files is not registered");
    await run(root, search);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeFixture(root: string, path: string, content: string): Promise<void> {
  const target = join(root, ...path.split("/"));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}
