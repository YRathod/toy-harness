import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export function logRunEvent(type: string, details: Record<string, unknown>): void {
  console.log(JSON.stringify({ type, ...details }));
}

export async function captureRunLog<T>(
  action: () => Promise<T>,
  capture: (content: string) => void,
): Promise<T> {
  const original = console.log;
  let content = "";
  console.log = (...args: unknown[]) => {
    const line = args.map(formatArgument).join(" ");
    content += `${line}\n`;
    original(...args);
  };

  try {
    return await action();
  } finally {
    console.log = original;
    capture(content);
  }
}

export async function writeRunLog(path: string, content: string): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  } catch (error: unknown) {
    console.error(`[run-log] ${error instanceof Error ? error.message : String(error)}`);
  }
}

function formatArgument(value: unknown): string {
  return typeof value === "string" ? value : String(value);
}
