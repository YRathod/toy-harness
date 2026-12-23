# Step 2.5.2: Targeted Discovery and Answer Completeness

Status: **FR-1 through FR-9 implemented; mocked and local end-to-end verification passed.**

## Context

Learning 2.5.1 showed that Qwen read only `package.json`, returned an honest non-answer, and Sarvam accepted it because `answerable = 0.530` barely passed the `0.5` gate.

A second trace showed additional failure modes: incomplete user input, simulated search, repeated discovery calls, an unclosed tool call, and a completion claim without edits or tests.

The fix must address discovery, execution boundaries, readiness, and completion evidence. Raising a threshold alone is insufficient.

## Goal

Resolve project terms to relevant implementation files, bound exploration, and return only responses supported by the evidence required for the task type.

## Required Flow

```text
user instruction
    ↓
route: general / project / unclear
task type: explain / change
    ↓
DISCOVER: bounded, read-only search and inspection
    ↓
explain → readiness gate → answer / inspect more / clarify
    ↓
change + relevant evidence → IMPLEMENT
    ↓
edit/write → run verification → readiness + completion gate
    ↓
answer / continue / bounded unresolved fallback
```

## Functional Requirements

### FR-1: Add `search_files`

Add a project-confined content-search capability to the existing registry.

Parameters:

```ts
{
  query: string;  // required, non-empty literal text
  path?: string;  // optional project-relative directory; defaults to "."
}
```

Behavior:

- Search recursively with case-insensitive literal matching.
- Treat the query as text, not a regular expression or shell command.
- Return matches as `project/path:lineNumber: matching line`.
- Sort results by path and line number for deterministic output.
- Return `No matches found` when there are no matches.
- Reuse the existing project-root path checks.
- Do not follow directory symlinks outside the project.
- Skip binary files, environment files, private keys, and credential files.
- Exclude at least `.git/`, `node_modules/`, `dist/`, `backup/`, `run/`, and `%LocalAppData%/`.
- Limit output to 50 matches and 12,000 characters, whichever comes first.
- Append a visible truncation notice when either limit is reached.
- Use existing Node.js capabilities; no new runtime dependency is required.

The tool description must explain that content search is useful when a project term does not correspond to an obvious filename. Keep tool-related wording out of the static system prompt.

### FR-2: Bound Discovery and Implementation Phases

Add explicit per-run state in `src/agent.ts`:

```ts
phase: "discover" | "implement";
taskType: "explain" | "change";
attemptedCalls: Set<string>;
discoverySteps: number;
```

Routing must obtain `taskType` through a `choice` question in the same Sarvam routing request. General questions default to `explain`.

Phase rules:

- Project tasks begin in `discover`.
- `discover` exposes only `list_files`, `search_files`, and `read_file`.
- Explanation tasks remain in `discover` through their final answer.
- Change tasks enter `implement` only after `evidence_relevant >= 0.75`.
- A successful file read alone does not establish relevance.
- `implement` exposes `read_file`, `list_files`, `search_files`, `write_file`, `edit_file`, and `bash`.
- The evidence-relevance assessment used for the transition must be logged and must not require a final answer candidate.

Duplicate and budget rules:

- Identify a discovery call by its name plus normalized arguments.
- Reject duplicate discovery calls without executing them and return a visible tool error to Qwen.
- Increment `discoverySteps` for every requested discovery call, including rejected duplicates.
- Use a configurable default `maxDiscoverySteps = 6`.
- Reset the candidate-retry counter when a successful call adds new evidence.
- Keep the discovery-step cap independent of candidate retries so resets cannot create unbounded exploration.
- At the cap, stop discovery and produce the bounded unresolved response instead of accepting unsupported claims.

### FR-3: Resolve References Before Clarifying

For a project-specific code question, Qwen must be able to resolve an unfamiliar term through `search_files` and then inspect matching files with `read_file`.

For implementation explanations:

- `list_files` and `search_files` provide navigation evidence.
- Navigation alone must not establish implementation readiness.
- At least one relevant implementation file must be read before an implementation answer can be accepted.
- A search with no matches should lead to another search term or directory inspection.
- A candidate must not ask the user for a path or offer to inspect files when that information remains discoverable from the project.

Do not hardcode a special mapping for `registry`, `src/agent.ts`, or any other query-specific answer. The mechanism must work for general project symbols and concepts.

### FR-4: Separate Readiness Dimensions

Replace `answerable` with `evidence_relevant` and add `candidate_complete`. Keep `grounded` and `clarify`. Ask all four as `bool` questions in one Sarvam final-readiness request.

Definitions:

- `evidence_relevant`: the collected evidence contains the implementation or other facts needed for the original request.
- `candidate_complete`: the candidate directly addresses the original request and provides the required findings.
- `grounded`: the evidence supports the candidate's factual claims.
- `clarify`: missing user intent cannot be resolved through project inspection.

`candidate_complete` must be false for a candidate that primarily offers to inspect, asks for a discoverable path, or describes unrelated findings without answering the question.

`grounded` must evaluate factual support only. Completeness belongs to `candidate_complete`.

Also expose an evidence-only relevance assessment for the FR-2 phase transition. It must use the original request and collected evidence without requiring a candidate answer.

### FR-5: Strengthen the Acceptance Gate

Use these provisional defaults:

```text
acceptanceThreshold     = 0.75
clarificationThreshold  = 0.50
```

For explanation tasks, evaluate outcomes in this order:

```text
1. evidence_relevant ≥ 0.75
   and candidate_complete ≥ 0.75
   and grounded ≥ 0.75
   and clarify < 0.50
   → answer

2. evidence_relevant ≥ 0.75
   and clarify ≥ 0.50
   → clarify

3. otherwise
   → inspect_more
```

The second rule allows clarification only after relevant evidence establishes that the remaining ambiguity concerns user intent. An irrelevant-evidence candidate continues discovery even when it asks the user a question.

Change tasks must satisfy both this gate and FR-6 before returning a completion claim.

Make the thresholds configurable in `DiscoveryGate` so they can be calibrated without rewriting the gate.

### FR-6: Require Modification Completion Evidence

Explanation tasks require relevant, complete, grounded evidence as defined in FR-5.

Change tasks additionally require:

- At least one successful `write_file` or `edit_file` for the requested change.
- A successful execution of the project's standard verification command after the most recent mutation.
- For this repository, the standard verification command is `npm test`.
- Verification performed before a later mutation is stale and does not establish completion.
- A failed or partial test run does not establish completion.

Track mutation and verification evidence separately from navigation and source evidence.

When mutation or verification is missing, the harness must continue implementation within its budgets or return a bounded unresolved report. It must not claim that code was added, changed, or tested successfully.

### FR-7: Reject Malformed Tool Calls

Update `src/provider.ts` and the agent error path so an unclosed `<tool_call>` is never accepted as final text.

Behavior:

- Detect leftover `<tool_call>` markers after parsing complete blocks.
- Treat unclosed blocks, invalid JSON, and invalid call shapes as malformed model output.
- Do not execute partial calls.
- Return a concise correction instruction to Qwen and continue within the existing retry budget.
- Do not send malformed output to the readiness classifier as a final candidate.
- Preserve support for multiple valid tool-call blocks.

### FR-8: Support Complete File-Based Instructions

Add project-confined `@path` expansion in `src/cli.ts` so a complete requirement file reaches Qwen in one user message.

Example:

```bash
node dist/cli.js "Implement @docs/steps/step2.5.2.md and run npm test."
```

Behavior:

- Replace `@docs/steps/step2.5.2.md` with the file's complete UTF-8 contents.
- Preserve the surrounding instruction.
- Send the expanded instruction once instead of splitting it by line.
- Apply project-root confinement and sensitive-file exclusions.
- Report missing, unreadable, outside-root, and sensitive files clearly.
- Log the expanded file path and character count.

A full multi-line input editor is optional; `@path` expansion satisfies the complete-instruction requirement.

### FR-9: Preserve Observable Interactions

Log:

- Every `search_files` call and its result.
- Route and task-type decisions.
- Phase transitions and discovery-step usage.
- Rejected duplicate calls.
- All four readiness probabilities and configured thresholds.
- Mutation and verification evidence used for completion.
- Malformed-tool-call corrections.
- Expanded `@path` and character count.
- The selected `answer`, `inspect_more`, `clarify`, or `limit_reached` outcome.

Keep existing Qwen, tool, and Sarvam request/response logs.

## Non-Functional Requirements

- Preserve the existing provider interfaces and CLI composition.
- Keep classifier context selective and bounded.
- Produce deterministic search ordering.
- Add no runtime dependency for content search or `@path` expansion.
- Preserve the current static system prompt.
- Keep external Sarvam calls disabled in automated tests through injected mocks.

## Out of Scope

- Switching the Qwen or Sarvam model.
- A threshold-only change.
- Hardcoded answers for the tool-registry question.
- Recursive `list_files`; content search addresses reference resolution directly.
- Step 3 approvals and global execution/token budgets.
- Step 4 Qwen-history compaction.
- A full multi-line terminal editor when `@path` is available.

## Acceptance Criteria

### AC-1: Registry Regression

For `how does tool registry work for this project?`:

1. Qwen searches for `registry` within the project or `src/`.
2. Qwen reads `src/agent.ts` and, when needed, `src/tools.ts`.
3. The final answer explains registry construction, tool-spec advertisement, name lookup, execution, and result return.
4. The harness accepts only when all acceptance dimensions pass.
5. The response does not ask the user for a path.

### AC-2: Honest Non-Answer Regression

Given root-listing and `package.json` evidence plus a candidate that offers to inspect another file, the result must be `inspect_more` when relevance or completeness is below `0.75`, even when grounding is high.

A readiness result equivalent to the observed `answerable = 0.530` must no longer pass.

### AC-3: Discoverable-Path Request

A candidate asking the user for a source path while relevant source remains searchable must trigger `inspect_more`, not final output or clarification.

### AC-4: Genuine Ambiguity

When relevant evidence has been inspected and the remaining question concerns user intent that the project cannot resolve, the harness may return one targeted clarification.

### AC-5: Search Safety and Bounds

Tests must cover literal matching, deterministic output, no matches, excluded directories, secret files, project-root confinement, and both output limits.

### AC-6: Navigation Is Not Implementation Evidence

A code-behavior answer based only on directory listings or search matches must continue discovery until a relevant implementation file is read.

### AC-7: Bounded Behavior

Repeated weak candidates and repeated discovery calls must reach their respective limits without unbounded model calls. New evidence resets candidate retries without resetting the discovery-step cap.

### AC-8: Existing Behavior

The complete existing test suite must continue to pass, with readiness mocks updated to the new four-question contract.

### AC-9: Phase Boundary

During `discover`, mutation and shell tools must not be advertised or executed. A change task enters `implement` only after relevant evidence passes. An explanation task never requires that transition.

### AC-10: Duplicate Suppression

A repeated discovery call with equivalent arguments must not execute twice. It must return visible feedback and count toward the discovery-step cap.

### AC-11: Modification Completion

A change-task response claiming success must be rejected when mutation evidence is missing, verification is missing or failed, or a later mutation invalidates earlier verification. A successful mutation followed by `npm test` must satisfy this requirement when the readiness gate also passes.

### AC-12: Malformed Tool Call Recovery

An unclosed `<tool_call>` must produce a correction round and must not execute a partial call or reach the readiness gate as a final answer. Valid single and multiple calls must continue to work.

### AC-13: Complete `@path` Input

A prompt containing `@docs/steps/step2.5.2.md` must deliver the complete file plus surrounding instruction to Qwen once. Tests must also cover missing, outside-root, and sensitive paths.

## Verification

Run:

```bash
npm test
```

Add mocked agent regressions for AC-1 through AC-4 and AC-6 through AC-13. Add tool-level tests for AC-5 and CLI-level tests for AC-13. Recreate old failure traces with mocks rather than depending on ignored local log files.

Also exercise the real CLI with local Qwen and a local Sarvam protocol stub. Live Sarvam evaluation should record scores for several project questions before treating `0.75` as a calibrated permanent threshold.

## Expected Changes

- `src/tools.ts`: FR-1 implemented; share path and sensitive-file safeguards where appropriate.
- `src/agent.ts`: add task type, phases, duplicate suppression, discovery steps, completion evidence, and malformed-output recovery.
- `src/discovery.ts`: add task-type routing, evidence-only relevance, four readiness dimensions, and new thresholds.
- `src/provider.ts`: detect malformed tool-call output.
- `src/cli.ts`: expand project-confined `@path` instructions.
- `src/agent-tests.ts`, `src/tools-tests.ts`, and CLI test setup: add regressions.
- `docs/STEP-2.5-discovery.md`: update the implemented design after verification.

## Verification Result

`npm test` reports **33 passed, 0 failed**, including the original FR-1 tests and the new routing, phase, readiness, completion, malformed-call, and `@path` tests.

Local end-to-end runs with real Qwen and a Sarvam protocol stub verified:

- `@path` expansion, registry content search, implementation read, and four-score readiness acceptance.
- Controlled file creation with exact content, followed by `npm test` and acceptance with `mutationVersion=1` and `verifiedVersion=1`.

The protocol stub always returned high readiness scores, so these runs verified wiring rather than classifier judgment. Live Sarvam evaluation and threshold calibration remain pending.

## Completion Evidence

Full Step 2.5.2 implementation is complete when all acceptance criteria pass, `npm test` is green, explanation and modification tasks satisfy their respective evidence gates, and the resulting interactions are visible in the logs.
