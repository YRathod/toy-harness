import { createInterface } from "node:readline/promises";
import { createAgent } from "./agent.js";
import { expandPrompt } from "./prompt.js";
import { SarvamChatProvider } from "./sarvam-chat-provider.js";
import { SarvamProvider } from "./sarvam-provider.js";
import { createCodingTools } from "./tools.js";
import type { ChatMessage } from "./types.js";

const provider = new SarvamChatProvider();
let terminal: ReturnType<typeof createInterface> | undefined;
const agent = createAgent({
  provider,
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

  const expanded = await expandPrompt(input, process.cwd());
  for (const file of expanded.expansions) {
    console.log(`[prompt] expanded=${file.path} characters=${file.characters}`);
  }
  const result = await agent.run(expanded.text, messages);
  messages = result.messages;
  console.log(`\nassistant> ${result.text}`);
  return true;
}

const prompt = process.argv.slice(2).filter((argument) => argument !== "--analyze").join(" ").trim();
if (prompt) {
  await ask(prompt);
} else if (process.stdin.isTTY) {
  terminal = createInterface({ input: process.stdin, output: process.stdout });
  console.log("Step 2.5.2: bounded discovery, implementation evidence, and @path prompts enabled. Type /exit to quit.");

  const interactiveTerminal = terminal;
  while (true) {
    const input = (await interactiveTerminal.question("\nyou> ")).trim();
    if (!(await ask(input))) break;
  }

  interactiveTerminal.close();
  terminal = undefined;
} else {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const input = Buffer.concat(chunks).toString("utf8");
  for (const line of input.split(/\r?\n/)) {
    if (!(await ask(line.trim()))) break;
  }
}
