# BUG-001: Documentation Alone Satisfies an Implementation Plan

**Status:** Open
**Observed in:** `run/step2.5.2_3.txt`
**Planned fix:** Step 3, FR-1.1

## Summary

A request to analyze Step 3 FR-1 and plan its implementation was accepted after Qwen read only `docs/steps/step3.md`. Qwen restated the specification but did not inspect or reference the current implementation.

The evidence was real documentation evidence. The bug is that the harness treated it as sufficient for a code-grounded implementation plan.

## Reproduction

```text
read docs/steps/step3.md and analyze FR-1 and plan implementation
```

Observed flow:

1. Sarvam routed the request as `project / explain` (`run/step2.5.2_3.txt:70`).
2. Qwen read only `docs/steps/step3.md` (`:102-108`).
3. Qwen produced a 564-token response that repeated FR-1 and offered generic next steps (`:262-267`).
4. Sarvam accepted with relevance `0.928`, completeness `0.945`, and grounding `0.946` (`:347-349`).

## Expected

For a plan that modifies existing project behavior, the agent should inspect the requirement and relevant current implementation before returning a plan.

The response should identify concrete files, functions or data structures, proposed changes, and verification. For this request, likely inspection targets include `src/agent.ts`, `src/discovery.ts`, and `src/tools.ts`; their relevance must be established through inspection rather than hardcoded.

## Actual

The response was a specification summary, not an actionable implementation plan. It suggested implementing search logic without establishing that `search_files` already exists.

The high grounding score is understandable: the document supported Qwen's repeated statements. Relevance and completeness were false positives for the requested deliverable.

## Root Causes

1. **Missing deliverable type:** `taskType` supports only `explain | change`, so implementation planning falls into ordinary explanation.
2. **Undifferentiated file evidence:** every successful `read_file` becomes `source`, including Markdown documentation (`src/agent.ts:306-309`).
3. **Weak assessment precondition:** any `source` evidence can satisfy `hasSourceEvidence` (`src/agent.ts:86-88`).
4. **Generic readiness criteria:** completeness does not explicitly require an implementation plan to map requirements onto current code (`src/discovery.ts:131-137`).

This is an evidence-type and deliverable-semantics bug. Head-only truncation is not the cause of this particular trace because FR-1 was present in the supplied excerpt.

## Streamlined Fix Requirements

### 1. Add Implementation Planning as a Read-Only Deliverable

Extend routing with `taskType: "plan"` for requests that should produce an implementation plan without changing files.

Add a routing decision for whether current code is required. Plans for existing project behavior require it; conceptual or explicitly document-only planning may not.

A `plan` remains in read-only discovery and never requires a mutation or test execution before returning the plan itself.

### 2. Distinguish Evidence Artifacts

Add harness-derived artifact metadata to evidence, distinguishing at least:

```text
documentation | implementation | configuration | other
```

Derive this from successful tool results and project paths, not model declarations. Do not treat every `read_file` result as implementation evidence.

### 3. Enforce the Evidence Precondition

When an implementation plan requires current code:

- Requirement documentation alone must produce `inspect_more`.
- At least one relevant implementation artifact must be inspected before plan acceptance.
- An irrelevant source file must not satisfy the requirement; Sarvam still evaluates relevance.
- Retry feedback should request current implementation evidence specifically.

### 4. Grade the Requested Deliverable

For implementation plans, refine readiness semantics:

- **Relevance:** evidence includes the requirements and current implementation needed for the plan.
- **Completeness:** the candidate names actual files and functions/data structures, explains concrete changes, and includes verification.
- **Completeness is false** when the candidate merely restates a specification, gives generic steps, or ends by offering to do the analysis.
- **Grounding:** every claim about current code is supported by implementation evidence.

Use these criteria alongside the deterministic evidence precondition; neither replaces the other.

## Acceptance Tests

1. Reproduce this trace: documentation-only planning triggers `inspect_more` despite high mocked grounding.
2. After relevant implementation evidence arrives, a concrete plan can pass without file mutations.
3. A candidate that merely paraphrases the specification is incomplete even after source inspection.
4. A documentation-only explanation can still pass with documentation evidence.
5. A conceptual plan that does not require current code is not forced to inspect `src/`.
6. An irrelevant implementation file does not establish evidence relevance.
7. Existing explanation and change behavior remains intact.

## Non-Goals

- Hardcoding the phrase `plan implementation`, specific source paths, or the registry example.
- Requiring mutations or `npm test` for a read-only plan.
- Treating model-reported paths, symbols, or `files_read` as verified evidence.
