import { exec } from "node:child_process";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { JsonObject, ToolSpec } from "./types.js";

const execAsync = promisify(exec);
const EXCLUDED_SEARCH_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "backup",
  "run",
  "%localappdata%",
]);
const SEARCH_TRUNCATION_NOTICE = "\n... Truncated: search output limit reached ...";
const MAX_SEARCH_CONTENT_CHARS = 12_000 - SEARCH_TRUNCATION_NOTICE.length;
const READ_TRUNCATION_NOTICE = "\n... Truncated: read output limit reached ...";
const DEFAULT_READ_LINE_COUNT = 40;
const MAX_READ_LINE_COUNT = 200;
const MAX_READ_CONTENT_CHARS = 12_000;

export interface ToolDefinition {
  spec: ToolSpec;
  execute(args: JsonObject): Promise<string>;
}

export function tool(
  name: string,
  description: string,
  parameters: JsonObject,
  execute: (args: JsonObject) => Promise<string>,
): ToolDefinition {
  return {
    spec: { type: "function", function: { name, description, parameters } },
    execute,
  };
}

export function createCodingTools(rootDirectory: string): ToolDefinition[] {
  const root = resolve(rootDirectory);
  const resolvePath = (path: string): string => {
    const target = resolve(root, path);
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw new Error("Path must stay inside the project root");
    }
    return target;
  };

  return [
    tool(
      "read_file",
      "Read a UTF-8 text file. Use startLine from a search match and lineCount for focused, numbered source chunks.",
      {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative file path" },
          startLine: { type: "number", description: "First line to read; defaults to 1" },
          lineCount: {
            type: "number",
            description: `Lines to read; defaults to ${DEFAULT_READ_LINE_COUNT}, maximum ${MAX_READ_LINE_COUNT}`,
          },
        },
        required: ["path"],
      },
      async (args) => {
        const path = resolvePath(stringArg(args, "path"));
        const content = await readFile(path, "utf8");
        const startLine = optionalPositiveIntegerArg(args, "startLine");
        const lineCount = optionalPositiveIntegerArg(args, "lineCount", MAX_READ_LINE_COUNT);
        if (startLine === undefined && lineCount === undefined) return content;
        return formatRangedRead(
          content,
          relative(root, path).split(sep).join("/"),
          startLine ?? 1,
          lineCount ?? DEFAULT_READ_LINE_COUNT,
        );
      },
    ),
    tool(
      "list_files",
      "List files and directories in one project directory. Directory names end with /.",
      {
        type: "object",
        properties: { path: { type: "string", description: "Directory path; defaults to ." } },
      },
      async (args) => {
        const path = optionalStringArg(args, "path") ?? ".";
        const entries = await readdir(resolvePath(path), { withFileTypes: true });
        return entries
          .map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
          .sort()
          .join("\n");
      },
    ),
    tool(
      "search_files",
      "Search file contents recursively for a case-insensitive literal string. Use it to locate code when a project term does not map to an obvious filename. Returns path:line: text and skips generated files and secrets.",
      {
        type: "object",
        properties: {
          query: { type: "string", description: "Literal text to find" },
          path: { type: "string", description: "Directory to search; defaults to ." },
        },
        required: ["query"],
      },
      async (args) => {
        const query = stringArg(args, "query");
        const path = optionalStringArg(args, "path") ?? ".";
        const projectRoot = await realpath(root);
        const searchRoot = await realpath(resolvePath(path));
        if (searchRoot !== projectRoot && !searchRoot.startsWith(`${projectRoot}${sep}`)) {
          throw new Error("Path must stay inside the project root");
        }

        const files = (await collectSearchFiles(searchRoot)).sort();
        const normalizedQuery = query.toLowerCase();
        const matches: string[] = [];
        let characters = 0;
        let truncated = false;

        outer: for (const file of files) {
          const content = await readFile(file, "utf8");
          if (content.includes("\0")) continue;
          const displayPath = relative(projectRoot, file).split(sep).join("/");
          const lines = content.split(/\r?\n/);

          for (let index = 0; index < lines.length; index += 1) {
            if (!lines[index].toLowerCase().includes(normalizedQuery)) continue;
            const match = `${displayPath}:${index + 1}: ${lines[index]}`;
            const addedCharacters = match.length + (matches.length > 0 ? 1 : 0);
            if (matches.length >= 50 || characters + addedCharacters > MAX_SEARCH_CONTENT_CHARS) {
              truncated = true;
              break outer;
            }
            matches.push(match);
            characters += addedCharacters;
          }
        }

        if (matches.length === 0) return "No matches found";
        return matches.join("\n") + (truncated ? SEARCH_TRUNCATION_NOTICE : "");
      },
    ),
    tool(
      "write_file",
      "Create or completely overwrite a UTF-8 text file. Parent directories are created.",
      {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string", description: "Complete new file content" },
        },
        required: ["path", "content"],
      },
      async (args) => {
        const path = resolvePath(stringArg(args, "path"));
        const content = args.content;
        if (typeof content !== "string") throw new Error("content must be a string");
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content, "utf8");
        return `Wrote ${stringArg(args, "path")}`;
      },
    ),
    tool(
      "edit_file",
      "Replace text in a file. old_text must occur exactly once, including all whitespace.",
      {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
        },
        required: ["path", "old_text", "new_text"],
      },
      async (args) => {
        const path = resolvePath(stringArg(args, "path"));
        const oldText = stringArg(args, "old_text");
        const newText = args.new_text;
        if (typeof newText !== "string") throw new Error("new_text must be a string");
        const content = await readFile(path, "utf8");
        const occurrences = content.split(oldText).length - 1;
        if (occurrences !== 1) {
          throw new Error(`old_text must occur exactly once; found ${occurrences}`);
        }
        await writeFile(path, content.replace(oldText, newText), "utf8");
        return `Edited ${stringArg(args, "path")}`;
      },
    ),
    tool(
      "bash",
      "Run one shell command in the project root. Use it to run builds, tests, and programs.",
      {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
      async (args) => {
        const { stdout, stderr } = await execAsync(stringArg(args, "command"), {
          cwd: root,
          timeout: 30_000,
          maxBuffer: 1_000_000,
          windowsHide: true,
        });
        return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") || "Command exited 0";
      },
    ),
  ];
}

function formatRangedRead(
  content: string,
  displayPath: string,
  startLine: number,
  lineCount: number,
): string {
  const lines = content.split(/\r?\n/);
  if (startLine > lines.length) {
    throw new Error(`startLine must be between 1 and ${lines.length}`);
  }

  const lastRequestedLine = Math.min(lines.length, startLine + lineCount - 1);
  const selected: string[] = [];
  let endLine = startLine - 1;

  for (let lineNumber = startLine; lineNumber <= lastRequestedLine; lineNumber += 1) {
    const line = `${lineNumber}: ${lines[lineNumber - 1]}`;
    const header = `${displayPath}:${startLine}-${lineNumber}`;
    const characters =
      header.length +
      1 +
      [...selected, line].join("\n").length +
      READ_TRUNCATION_NOTICE.length;
    if (characters > MAX_READ_CONTENT_CHARS) break;
    selected.push(line);
    endLine = lineNumber;
  }

  if (selected.length === 0) {
    throw new Error(`Line ${startLine} exceeds the read output limit`);
  }

  const truncated = endLine < lines.length;
  return `${displayPath}:${startLine}-${endLine}\n${selected.join("\n")}${
    truncated ? READ_TRUNCATION_NOTICE : ""
  }`;
}

function optionalPositiveIntegerArg(
  args: JsonObject,
  name: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

async function collectSearchFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_SEARCH_DIRECTORIES.has(entry.name.toLowerCase())) {
        files.push(...(await collectSearchFiles(path)));
      }
    } else if (entry.isFile() && !isSensitiveFile(entry.name)) {
      files.push(path);
    }
  }

  return files;
}

export function isSensitiveFile(name: string): boolean {
  const normalized = name.toLowerCase();
  return (
    normalized === ".env" ||
    normalized.startsWith(".env.") ||
    normalized === "auth.json" ||
    normalized === "id_rsa" ||
    normalized === "id_ed25519" ||
    normalized.endsWith("-key.txt") ||
    /^credentials.*\.json$/.test(normalized) ||
    /^secrets.*\.json$/.test(normalized) ||
    /\.(?:key|pem|pfx|p12)$/.test(normalized)
  );
}

function stringArg(args: JsonObject, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || !value) throw new Error(`${name} must be a non-empty string`);
  return value;
}

function optionalStringArg(args: JsonObject, name: string): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value) throw new Error(`${name} must be a non-empty string`);
  return value;
}
