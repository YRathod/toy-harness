# Experiment 2: Semantic Evidence Handoff

**Status:** Pending

## Problem

Qwen can read a file and produce a useful summary, but it may not identify the exact source ranges Sarvam needs. The current harness sends Sarvam only the beginning of each tool result, which can omit the implementation behind Qwen's claims.

A summary alone cannot independently verify its own grounding. The missing link is a reliable way to turn Qwen's code understanding into verified source evidence.

## Hypothesis

Qwen can provide a **concept/feature name, relevant paths, and symbols** instead of exact line ranges. The harness can resolve those hints into deterministic source chunks for Sarvam.

This uses Qwen for semantic discovery and the harness for source extraction and verification.

## Candidate Handoff

```json
{
  "concept": "tool registry",
  "summary": "The registry maps tool names to definitions, executes the selected definition, and returns its result.",
  "paths": ["src/agent.ts"],
  "symbols": [
    "registry",
    "registry.get",
    "definition.execute",
    "messages.push"
  ]
}
```

The summary must follow Step 3's concise-candidate rule: at most five lines, no pasted source code, and path references where useful.

## Experimental Flow

```text
Qwen reads source
    ↓
Concise summary + concept + paths + relevant symbols
    ↓
Harness searches the supplied paths for the symbols
    ↓
Harness extracts matched lines plus surrounding context
    ↓
Sarvam receives the original question, summary, and verified chunks
    ↓
Existing relevance, completeness, grounding, and clarification gate
```

For the example above, the harness should recover evidence including:

- `src/agent.ts:39` — registry construction.
- `src/agent.ts:187-189` — lookup and execution.
- `src/agent.ts:195-201` — result logging and conversation history.

## Rules

- Treat concepts, paths, symbols, and summaries as model-generated hints, not verified evidence.
- Resolve symbols through project-confined search and extract source deterministically.
- Include each matched line and a bounded amount of surrounding context.
- Keep the normal tool-call protocol; the handoff does not introduce a model-directed `next_action` executor.
- Derive files actually inspected from successful harness operations.
- If a symbol is absent or a range is insufficient, continue focused discovery within existing budgets or return an unresolved result.
- Sarvam must receive raw source chunks; Qwen's summary and rationale cannot replace them.

## Evaluation

Use `run/step2.5.2_2.txt` as the baseline and compare head-only evidence with semantic-handoff evidence for the same candidates.

Test:

1. The example symbols recover construction, lookup, execution, and result-handling chunks.
2. An incorrect or invented symbol produces no fabricated evidence.
3. An unsupported summary cannot become grounded merely because it names real symbols.
4. Missing context triggers another focused search/read or a bounded unresolved result.
5. Classifier token usage remains within the Step 3 evidence budget.

During live evaluation, record readiness scores, retry count, and token usage. Review whether the recovered chunks actually cover each candidate claim.

## Relationship to Other Work

Step 3 defines evidence fidelity and concise candidates. This experiment tests one acquisition strategy for those requirements. Experiment 1 can later use the reviewed traces as calibration priors after evidence fidelity is reliable.
