import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertEqual, type TestCase } from "./harness.js";
import { captureRunLog, writeRunLog } from "./run-log.js";

export const runLogTests: TestCase[] = [
  {
    name: "run log capture saves console diagnostics and restores logging",
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), "run-log-success-"));
      const original = console.log;
      const path = join(directory, "run.log");
      try {
        let capturedContent = "";
        const result = await captureRunLog(async () => {
          console.log("route=project");
          console.log("read_file=success");
          return "result";
        }, (captured) => {
          capturedContent = captured;
        });
        await writeRunLog(path, capturedContent);
        assertEqual(result, "result");
        assertEqual(console.log, original);
        const fileContent = await readFile(path, "utf8");
        assertEqual(fileContent, "route=project\nread_file=success\n");
      } finally {
        console.log = original;
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
  {
    name: "run log capture preserves the original exception",
    run: async () => {
      const directory = await mkdtemp(join(tmpdir(), "run-log-error-"));
      const original = console.log;
      const path = join(directory, "run.log");
      const failure = new Error("Provider failed");
      try {
        let caught: unknown;
        let capturedContent = "";
        try {
          await captureRunLog(async () => {
            console.log("before failure");
            throw failure;
          }, (captured) => {
            capturedContent = captured;
          });
        } catch (error: unknown) {
          caught = error;
        }
        await writeRunLog(path, capturedContent);
        assertEqual(caught, failure);
        assertEqual(console.log, original);
        assertEqual(await readFile(path, "utf8"), "before failure\n");
      } finally {
        console.log = original;
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
];
