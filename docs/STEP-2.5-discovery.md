# Step 2.5–2.5.2: Evidence-Guided Coding Agent

Status: **implemented**, with Step 3 FR-1 evidence fidelity additions, 46 passing tests, and real Qwen plus Sarvam protocol-stub verification of ranged classifier evidence.

## First Principle

An empty `toolCalls` array produces a candidate response. Explanation answers require relevant, complete, grounded evidence. Change completion additionally requires a successful mutation and current verification.

## Architecture

```text
user instruction or @path expansion
    ↓
Sarvam route: general / project / unclear
Sarvam task type: explain / change
Sarvam implementation evidence required: bool
    ↓
DISCOVER: list_files / search_files / read_file
    ↓
explain → four-score readiness gate
    ↓
change + relevant evidence → IMPLEMENT
    ↓
write_file / edit_file / bash
    ↓
mutation + current npm test + readiness gate
    ↓
answer / inspect more / clarify / honest bounded fallback
```

Qwen generates responses and tool calls. Sarvam Prism supplies routing and readiness decisions. The harness enforces phases, budgets, evidence requirements, and final acceptance.

## Components

- `src/agent.ts`: per-run state machine, tool boundaries, duplicate suppression, evidence tracking, and completion gates.
- `src/discovery.ts`: routing, evidence-only relevance, four readiness dimensions, and thresholds.
- `src/tools.ts`: coding tools, including bounded project-confined `search_files`.
- `src/provider.ts`: Qwen transport, complete tool-call parsing, and malformed-output signaling.
- `src/sarvam-provider.ts`: Sarvam System One transport and typed response parsing.
- `src/prompt.ts`: project-confined `@path` expansion.
- `src/cli.ts`: provider injection and complete prompt delivery.
- `src/types.ts`: shared provider, completion, and classifier contracts.

## Routing

One Sarvam request returns:

- `route`: `general`, `project`, or `unclear`.
- `taskType`: `explain` or `change`.
- `requiresImplementation`: whether file contents are required instead of navigation alone.

General questions default to explanation without project-evidence requirements. Change tasks always require implementation evidence.

## Discovery Boundaries

Each project run begins in `discover` with only `list_files`, `search_files`, and `read_file` advertised. Mutation or shell calls emitted during this phase return visible errors without executing.

Discovery state includes:

```ts
phase: "discover" | "implement";
attemptedCalls: Set<string>;
discoverySteps: number;
```

Defaults:

- Six requested discovery calls per run, including rejected duplicates.
- Two rejected candidates or malformed-output corrections before an honest fallback.
- Candidate retries reset when a successful call adds evidence; the discovery-step cap does not reset.

Duplicate calls are identified by tool name and sorted arguments. They return an error without executing again.

## Evidence

Successful results are classified as:

- `navigation`: `list_files` and `search_files`.
- `source`: `read_file`.
- `mutation`: successful `write_file` or `edit_file`.
- `verification`: successful `npm test` after a mutation.
- `execution`: other successful shell commands.

Failed reads do not count as evidence or target coverage. Failed shell executions are recorded as `execution` with `outcome: "error"` so their output can inform readiness, but they never establish mutation or verification. Navigation alone cannot satisfy a request marked as requiring implementation evidence.

`read_file` supports optional `startLine` and `lineCount` arguments for numbered, complete-line chunks. Evidence records normalized paths, actual line ranges when available, success/error outcomes, and excerpts of at most 2,000 characters. Shell excerpts preserve the tail where failures commonly appear.

Classifier evidence selection prioritizes required-target source chunks, other source chunks, mutations and verification, then navigation and other execution. It preserves deterministic chronological order within each category, includes at most 16,000 characters, and logs omitted targets. Recent messages and the candidate answer remain separately bounded. Qwen history compaction remains Step 4 work.

## Readiness Gate

Project candidates are assessed with four `bool` questions:

- `evidence_relevant`: necessary implementation or facts are present.
- `candidate_complete`: the candidate directly completes the request.
- `grounded`: factual claims are supported by evidence.
- `clarify`: only the user can resolve the remaining intent.

Defaults:

```text
acceptanceThreshold    = 0.75
clarificationThreshold = 0.50
```

Explanation acceptance requires relevance, completeness, and grounding at least `0.75`, with clarification below `0.50`. Relevant evidence with clarification at least `0.50` produces a targeted question. Other candidates continue discovery within the budgets.

Both candidate-driven and tool-driven transitions from `discover` to `implement` require successful `read_file` evidence for every implementation target referenced by the request or a successfully read specification file, plus passing evidence-only relevance. Paths are normalized before coverage is checked. Failed reads do not satisfy coverage, and candidate-aware relevance cannot unlock mutation.

## Modification Completion

Every successful mutation increments `mutationVersion`. A successful `npm test` after that mutation sets `verifiedVersion` to the same value.

A change can return a completion claim only when:

```text
mutationVersion > 0
verifiedVersion === mutationVersion
readiness gate passes
```

Another mutation makes earlier verification stale. Failed tests do not establish verification. When evidence is missing, the agent continues implementation or returns a deterministic unresolved report rather than claiming success.

## Search and Complete Prompts

`search_files` performs case-insensitive literal content search with deterministic `path:line: match` output. It confines paths to the project, skips symlinks, secrets, binaries, dependencies, build output, backups, and run artifacts, and caps output at 50 matches or 12,000 characters.

`@path` expands a complete UTF-8 file into the user prompt while preserving surrounding instructions:

```bash
node dist/cli.js "Implement @docs/steps/step2.5.2.md and run npm test."
```

Expansion enforces project-root and sensitive-file checks and logs the path and character count.

## Malformed Tool Calls

The Qwen parser detects unclosed blocks, invalid JSON, and invalid call shapes. Malformed responses return a correction instruction without executing partial calls or entering the readiness gate. Valid single and multiple tool-call blocks remain supported.

## Provider Configuration

`SarvamProvider` uses:

- Model: `sarvam-prism`
- Default endpoint: `https://api.sarvam.ai/v2/systemone`
- Authentication: `SARVAM_API_KEY` in the `api-subscription-key` header
- Optional endpoint override: `SARVAM_BASE_URL`

With the live provider, selected recent messages, the current question, candidate answers, and tool excerpts are sent to Sarvam.

## Logging

The CLI exposes:

- Qwen and Sarvam requests/responses.
- Route, task type, and implementation-evidence decisions.
- Phase and discovery-step usage.
- Tool calls, results, and duplicate rejections.
- Four readiness scores and thresholds.
- Mutation and verification versions.
- Malformed-call corrections and `@path` expansions.
- Final acceptance, clarification, continuation, or bounded fallback.

## Verification

`npm test` reports **33 passed, 0 failed**.

Local end-to-end runs with real Qwen and a Sarvam protocol stub verified:

- `@path` expansion, registry search, source inspection, and readiness acceptance.
- Exact file creation followed by `npm test`, with matching mutation and verification versions.

The stub returned high readiness scores, so these runs verified wiring rather than classifier judgment. No live Sarvam call was made; threshold calibration with real classifications remains pending.

## Next Step

Step 3 adds approval gates for `write_file`, `edit_file`, and `bash`, plus global step and token budgets.
