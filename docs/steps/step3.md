# Step 3: Reliable Decisions and Safe Execution

Status: **Active — FR-1 implemented and verified with real Qwen plus a Sarvam protocol stub; FR-1.1 through FR-6 pending.**

Based on [How to Build a Coding Agent Harness](https://tej.as/blog/how-to-build-a-coding-agent-harness), Step 3 retains the original approval gates and global budgets. It also addresses evidence loss, token-limit truncation, and generic retries observed in `run/step2.5.2_2.txt`.

## Goal

Give the classifier relevant evidence, keep candidate answers concise, detect incomplete generation, and bound every task's execution and token usage.

## 3A: Reliable Decisions

### FR-1: Preserve Relevant Evidence

Replace fixed head-only evidence excerpts with bounded, relevant evidence chunks.

- Identify source chunks by project-relative path, line range, and content.
- Use `search_files` matches to guide focused source reads around relevant lines.
- Preserve the implementation chunks needed to evaluate the candidate, including code beyond the first 2,000 characters of a file.
- Preserve useful verification output, especially failures near the end of command output.
- Apply explicit per-chunk and total classifier-context limits with deterministic selection.
- Derive inspected-file and evidence state from successful harness tool executions, never from model-reported `files_read` fields.
- Keep candidate summaries separate from factual evidence. A summary cannot satisfy evidence relevance or grounding by itself.

[Experiment 2](../experiments/exp2-pending.md) evaluates a semantic handoff—concept/feature, paths, and relevant symbols from Qwen—as one way to locate these verified chunks without requiring Qwen to predict exact line ranges.

### FR-1.1: Ground Implementation Plans in Current Code

Fix [BUG-001](../bugs/BUG-001-docs-only-implementation-plan.md), where documentation alone incorrectly satisfied an implementation-planning request.

- Add a read-only `plan` task type and route whether the requested plan requires current code.
- Distinguish harness-derived documentation, implementation, configuration, and other evidence artifacts.
- When current code is required, documentation-only evidence must produce `inspect_more` and targeted feedback.
- Require relevant implementation evidence plus a concrete file/function-level change plan and verification before acceptance.
- Reject candidates that only restate a specification, even when their statements are grounded in that specification.
- Preserve document-only explanations and conceptual plans that do not require current code.

### FR-2: Detect Generation Finish Reasons

Extend the local Qwen response and TypeScript `Completion` contract with a finish reason.

- Return `end_turn` when generation produces the tokenizer's EOS token.
- Return `max_tokens` when generation reaches `max_new_tokens` without EOS.
- Log the finish reason and token usage for every Qwen response.
- Treat a `max_tokens` candidate as incomplete and request a concise correction within the applicable retry and global budgets.
- Do not send a truncated candidate to the readiness gate as an acceptable final answer.
- Continue handling malformed tool-call parsing separately from generation finish reasons.

### FR-3: Require Concise Candidates and Targeted Retries

Adopt this candidate instruction for project explanations and answer-correction rounds:

> Answer in at most five concise lines. Do not paste source code or file contents. Refer to project-relative paths and line numbers when useful.

Rules:

- A concise candidate must still pass all existing readiness and completion gates.
- Keep normal tool calls as the only tool-execution protocol; no second `next_action` execution path is required.
- Low `evidence_relevant` → request targeted search or source inspection.
- Low `candidate_complete` → request a direct answer to the original question without offers to inspect.
- Low `grounded` → request removal of unsupported claims or inspection of supporting evidence.
- `max_tokens` or a verbose candidate → request a shorter answer without pasted source.
- Include the failed dimensions and scores in retry logs. Feedback must reflect the actual failure instead of repeating generic discovery instructions.

## 3B: Execution Safety

### FR-4: Require Approval Before Side Effects

Use the original Step 3 approval set:

```text
write_file, edit_file, bash
```

- Prompt `y/N` separately before each approved tool execution; the default is `N`.
- Inject the approval callback into the agent so tests and other front ends can provide their own policy.
- Validate tool existence, phase, arguments, and duplicate restrictions before requesting approval.
- Noninteractive execution without an approval callback must deny side-effecting tools.
- On denial, return a visible tool error: `Approval denied for <tool>. Ask the user what to do instead.`
- A denied call must not execute, mutate files, or create mutation/verification evidence.
- Log the tool, arguments, and approval decision.

### FR-5: Add a Global Step Budget

Use the original default:

```text
maxSteps = 25 Qwen completion requests per agent.run()
```

- Count normal completions, candidate retries, malformed-output corrections, and clarification attempts.
- Stop before the request that would exceed the budget.
- Preserve the narrower discovery-step and candidate-retry limits inside this global budget.
- Return a deterministic unresolved result containing usage and current mutation/verification state when the budget is exhausted.

### FR-6: Add a Global Token Budget and Usage Reporting

Use the original default:

```text
maxTokens = 300,000 input + output tokens per agent.run()
```

- Track Qwen and Sarvam usage separately and as a combined total.
- Include routing, evidence assessment, readiness classification, correction, and clarification calls.
- Check recorded cumulative usage before starting another model request.
- Provider usage is known after a response, so an in-flight request may cross the budget; no subsequent request may start after exhaustion.
- Log per-call and cumulative input/output tokens and the configured budget.
- Return a deterministic unresolved result when the token budget is exhausted.

## Acceptance Criteria

1. Source lines beyond the first 2,000 characters can reach Sarvam with accurate path and line references within a bounded context.
2. Qwen responses at the output-token limit are identified as `max_tokens` and cannot pass as complete final candidates.
3. Explanation candidates receive the concise-summary instruction; retries distinguish relevance, completeness, grounding, and truncation failures.
4. Denied writes, edits, and shell commands never execute and return the explicit ask-the-user feedback.
5. An implementation loop reaches the global step cap even when narrower discovery limits no longer apply.
6. Token accounting includes both providers and prevents another request after budget exhaustion.
7. Logs expose evidence chunks, finish reasons, concise-answer corrections, approval decisions, retry causes, and budget usage.
8. Existing discovery, phase, mutation, and verification gates continue to pass their regression tests.
9. A current-code implementation plan cannot pass with documentation alone; after relevant source inspection, a concrete read-only plan can pass without mutations.

## Verification

Run `npm test` with mocked providers and approval callbacks. Add focused regressions for evidence chunks, finish reasons, concise retries, denial behavior, and both global budgets. Use real Qwen/Sarvam runs only for separate end-to-end evaluation.

## Later Work

- Step 4 reduces growing conversation history through truncation and compaction; Step 3 measures usage and enforces its budget.
- Experiment 1 evaluates classifier calibration priors after current-run evidence fidelity is fixed.
