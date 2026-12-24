# Coding Agent Harness: Learning Notes

Based on [How to Build a Coding Agent Harness](https://tej.as/blog/how-to-build-a-coding-agent-harness).

Current stage: **Step 3 FR-1 implemented; FR-1.1 next**, using Sarvam-hosted **Qwen 3.8 27B** for coding and **Sarvam Prism** for discovery classification.

## Roadmap

- **Step 0 — Memory:** keep conversation messages in an array.
- **Step 1 — Agent loop:** let the model request `read_file`; execute it and return the result.
- **Step 2 — Coding tools:** add `list_files`, `write_file`, `edit_file`, and `bash`.
- **Step 2.5 — Discovery:** [route requests and gate final answers with Sarvam Prism](STEP-2.5-discovery.md).
- **Step 2.5.1 — Failure analysis:** [why an honest non-answer passed](learning/learning2.5.1.md).
- **Step 2.5.2 — Targeted discovery:** [bounded phases, answer completeness, and modification evidence](steps/step2.5.2.md).
- **Step 2.5.2 — Trace analysis:** [four readiness assessments over evolving evidence](learning/learning2.5.2.md).
- **BUG-001 (open) — Planning evidence:** [documentation alone produced a false-positive implementation plan](bugs/BUG-001-docs-only-implementation-plan.md).
- **Experiment 1 (pending) — Classifier calibration:** [concept-specific historical priors](experiments/exp1-pending.md).
- **Experiment 2 (pending) — Evidence fidelity:** [semantic handoff with concepts, paths, and symbols](experiments/exp2-pending.md).
- **Feature (implemented) — Post-run analysis:** [opt-in deterministic summaries and blocker 5-whys](features/post-run-analysis.md).
- **Step 3 (active) — Reliability and safety:** [concise candidates, evidence fidelity, finish reasons, approvals, and global budgets](steps/step3.md).
- **Step 4 — Context:** truncate tool output, compact history, and track usage.
- **Step 5 — Phases:** give independent subtasks fresh contexts and short handoffs.
- **Step 6 — Local provider:** swap the model without changing the harness.
- **Step 7 — Other domains:** reuse the loop with a different tool registry.
- **Step 8 — Service:** add persistent sessions and streamed events.

## Step 0: What We Learned

- The model is stateless between calls; the harness-owned message array is its short-term memory.
- Restarting the process clears that memory.
- The system prompt shapes behavior but does not provide access to code, files, or logs.
- Without file access, the model may generate instructions or invent project details instead of admitting uncertainty.
- Logging the complete request and response is essential for understanding behavior.

## Step 1: What We Learned

The agent loop is:

```text
messages → model → tool call → harness executes → tool result → model → answer
```

- Tool calls are optional model output. Empty `toolCalls` means the harness receives a final answer and executes nothing.
- `read_file` requires an exact path. It works well for tasks such as `Read package.json and explain the scripts`.
- Broad requests such as `explain this codebase` are unreliable without `list_files` for discovering paths.
- A model can ignore available tools and hallucinate. Prompt instructions reduce this risk but cannot eliminate it.
- Tool errors must be returned to the model so it can recover or explain the failure.
- Coding-specialist models may improve output quality, but they still need harness-provided context and capabilities.

## Step 2: What We Learned

- `list_files` enables directory discovery before choosing which files to read.
- The registry keeps tool specifications and executable functions together.
- Multiple tool calls in one model response are executed sequentially by the harness.
- `edit_file` rejects ambiguous replacements unless `old_text` occurs exactly once.
- Write and shell tools allow real project changes and test execution; Step 3 adds approval gates and budgets.

## Step 2.5: What We Learned

- Empty `toolCalls` marks a candidate answer; project answers also need an evidence-readiness check.
- Sarvam Prism routes requests as `general`, `project`, or `unclear` and scores answerability, grounding, and clarification.
- Successful tool results become bounded evidence excerpts; failed calls remain visible to Qwen without counting as evidence.
- Incomplete candidates trigger discovery feedback, ambiguity triggers clarification, and a retry limit forces a bounded final response.
- Classifier calls use selective context and have separate request/response logs. Qwen history compaction remains a Step 4 task.

## Step 2.5.2: What We Learned

- Content search resolves project terms, but navigation alone is not implementation evidence.
- The harness must enforce discovery and implementation phases; prompt instructions alone do not create boundaries.
- Evidence relevance, candidate completeness, and factual grounding are independent readiness checks.
- Change completion requires a successful mutation and a current post-mutation `npm test`; earlier verification becomes stale after another edit.
- Duplicate suppression and a discovery-step cap prevent retry resets from creating unbounded exploration.
- Malformed tool output needs a correction round rather than final-answer handling.
- `@path` prompts deliver complete requirement files without multi-line paste loss.

## `plan_ready` Transition: What We Learned

- Premature or invalid tool calls are expected even with strong models; prompts alone cannot guarantee correct invocation timing.
- **State-dependent tool exposure**, also called dynamic tool exposure or capability gating, advertises transition tools only after deterministic prerequisites pass. This reduces premature calls and guides the model toward valid next actions.
- Dynamic exposure does not replace harness-side validation. The harness must still reject tools emitted outside the current state and return corrective feedback.

## Step 3 FR-1: What We Learned

- Search line numbers become useful evidence when `read_file` can retrieve focused, numbered ranges instead of only complete files.
- Classifier evidence needs normalized paths, actual line ranges, and deterministic target-aware selection; recency alone can discard the required implementation.
- Evidence budgets should bound both each chunk and the complete classifier selection.
- Failed shell output is useful error evidence, but it must never count as successful verification.

## Context Management

Every Step 1 model call resends the conversation, including previous tool output. This becomes expensive as history grows.

Use two separate data flows:

```text
Full transcript → storage for logs, auditing, and replay
Selective context → summary + current task + relevant excerpts → model
```

Step 4 adds truncation and compaction. Step 5 isolates independent work into fresh phases. Keep each tool call and its result together when pruning context.

## Next Experiment

Implement [Step 3 FR-1.1](steps/step3.md) to ground implementation plans in current code, then add finish-reason handling and concise, score-specific candidates. Approval gates and global step/token budgets remain in Step 3B.
