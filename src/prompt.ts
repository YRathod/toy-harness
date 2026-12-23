import { readFile, realpath } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import { isSensitiveFile } from "./tools.js";

export interface PromptExpansion {
  path: string;
  characters: number;
}

export interface ExpandedPrompt {
  text: string;
  expansions: PromptExpansion[];
}

export async function expandPrompt(
  prompt: string,
  rootDirectory: string,
): Promise<ExpandedPrompt> {
  const root = resolve(rootDirectory);
  const requestedPaths = [
    ...new Set([...prompt.matchAll(/@([^\s]+)/g)].map((match) => match[1])),
  ];
  let text = prompt;
  const expansions: PromptExpansion[] = [];

  for (const requestedPath of requestedPaths) {
    if (isSensitiveFile(basename(requestedPath))) {
      throw new Error(`Prompt file is sensitive: ${requestedPath}`);
    }
    const target = resolve(root, requestedPath);
    if (target !== root && !target.startsWith(`${root}${sep}`)) {
      throw new Error("Prompt file must stay inside the project root");
    }

    const projectRoot = await realpath(root);
    const filePath = await realpath(target);
    if (filePath !== projectRoot && !filePath.startsWith(`${projectRoot}${sep}`)) {
      throw new Error("Prompt file must stay inside the project root");
    }
    const content = await readFile(filePath, "utf8");
    const displayPath = relative(projectRoot, filePath).split(sep).join("/");
    text = text.split(`@${requestedPath}`).join(content);
    expansions.push({ path: displayPath, characters: content.length });
  }

  return { text, expansions };
}
