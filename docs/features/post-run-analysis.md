# Post-Run Analysis

Status: **CLI integration disabled; Kimi generates logs and analysis externally**

## Goal

Avoid a second paid LLM request after a coding run. The CLI runs the coding agent and prints its diagnostics; Kimi captures that output and writes the run log and analysis when requested.

## CLI Behavior

The CLI does not:

- Ask `Analyze this run?`.
- Call an analysis model.
- Write run artifacts.
- Display a generated analysis report.

The legacy `--analyze` argument is ignored for compatibility and never triggers an analysis request. All other arguments form the coding prompt.

## Kimi Workflow

When running the harness through Kimi:

1. Run `node dist/cli.js "<prompt>"` or `npm run eval:ab -- <options>` with the Bash tool.
2. Save the captured console output as `docs/runs/<timestamp>-<short-id>.log`.
3. Inspect the recorded model turns, token usage, tool calls, outcomes, and blocker.
4. Write `docs/runs/<timestamp>-<short-id>.analysis.md` directly, without another provider call.
5. Present the analysis or its important findings in Kimi's response.

Use one shared identifier for the log and analysis. Do not create artifacts when the user does not request a retained run record.

## Analysis Content

Use only facts established by the log:

- Original request and outcome.
- Ordered tool steps, targets, and success/error outcomes.
- What worked, failures, and the terminal blocker.
- Evidence-grounded 5-whys for blocked runs, stopping at `Not established by the recorded evidence` when the causal chain ends.
- Chat tokens and model-call counts by discovery, implementation, clarification, and analysis stage when available.
- Tool call/success/error counts and tokens from the model turn that requested each tool. Batched calls share turn tokens evenly; classifier tokens are excluded unless explicitly aggregated.

Do not invent missing token counts, tool outcomes, or causal explanations.

## Programmatic Utilities

`src/run-analysis.ts`, `src/run-log.ts`, and their tests remain available for experiments and external tooling. They are not imported by the CLI. `RunTelemetry` still records model-turn phase, chat usage, and emitted tool names in `AgentResult` for programmatic callers.

## Verification

- CLI code contains no analysis prompt, artifact-writing, or analysis-provider path.
- Existing analysis utility tests continue to pass independently.
- The full project test suite passes after removing the CLI integration.
