import { createInterface } from "node:readline/promises";
import { createAgent } from "./agent.js";
import { QwenProvider } from "./provider.js";
import { SarvamProvider } from "./sarvam-provider.js";
import { createCodingTools } from "./tools.js";
import type { ChatMessage } from "./types.js";

const agent = createAgent({
  provider: new QwenProvider(),
  classifier: new SarvamProvider(),
  tools: createCodingTools(process.cwd()),
});
let messages: ChatMessage[] = [
  {
    role: "system",
    content: `For project-specific questions, inspect the actual project before answering.
Never guess its directories, frameworks, dependencies, or architecture.
If you have not inspected relevant files, clearly say what information is missing.`,
  },
];

async function ask(input: string): Promise<boolean> {
  if (input === "/exit") return false;
  if (!input) return true;

  const result = await agent.run(input, messages);
  messages = result.messages;
  console.log(`\nqwen> ${result.text}`);
  return true;
}

const prompt = process.argv.slice(2).join(" ").trim();
if (prompt) {
  await ask(prompt);
} else if (process.stdin.isTTY) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  console.log("Step 2.5: Sarvam discovery and Qwen coding tools enabled. Type /exit to quit.");

  while (true) {
    const input = (await terminal.question("\nyou> ")).trim();
    if (!(await ask(input))) break;
  }

  terminal.close();
} else {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const input = Buffer.concat(chunks).toString("utf8");
  for (const line of input.split(/\r?\n/)) {
    if (!(await ask(line.trim()))) break;
  }
}
