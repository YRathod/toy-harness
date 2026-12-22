import { exec } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { JsonObject, ToolSpec } from "./types.js";

const execAsync = promisify(exec);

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
      "Read a UTF-8 text file from the project.",
      {
        type: "object",
        properties: { path: { type: "string", description: "Project-relative file path" } },
        required: ["path"],
      },
      async (args) => readFile(resolvePath(stringArg(args, "path")), "utf8"),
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
