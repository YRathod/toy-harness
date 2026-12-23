# Learning 2.5.1: Why an Honest Non-Answer Passed

## Context

Step 2.5 added Sarvam routing, Qwen discovery, evidence collection, and readiness classification. The local trace `run/step2.5__1.txt` tested:

```text
how does tool registry work for this project?
```

The harness returned a polite question about inspecting other files instead of explaining the tool registry.

## Observed Trace

1. Sarvam correctly routed the request to `project` with probability `0.830` (`run/step2.5__1.txt:27`).
2. Qwen asked the user for a path without inspecting the project (`run/step2.5__1.txt:57`).
3. Harness feedback triggered `list_files(".")`, followed by `read_file("package.json")`.
4. Qwen explicitly identified `src/` and `server/` as possible implementation locations, but did not inspect either (`run/step2.5__1.txt:164`).
5. Qwen returned a non-answer that offered to inspect more files (`run/step2.5__1.txt:264`).
6. Sarvam assessed the candidate as:

```text
answerable = 0.530
grounded   = 0.887
clarify    = 0.387
```

7. The `0.5` acceptance threshold produced `status=answer` (`run/step2.5__1.txt:340`).

Neither model received `src/agent.ts` or `src/tools.ts` as evidence. They could not infer the actual `Map`-based registry from a directory listing and `package.json`.

## Root Cause 1: Missing Reference Resolution

The harness had no step that translated a project term into relevant source locations:

```text
"tool registry" → search for "registry" → read src/agent.ts and src/tools.ts
```

Qwen had to guess paths from directory names. Its language prior associated “registry” with configuration or packages, so it selected `package.json`.

The existing `list_files` capability already accepted a directory path. Recursive listing was not required to inspect `src/`; Qwen explicitly considered that directory and chose not to open it. The technical gap was targeted reference resolution, not access to directory names.

## Root Cause 2: Incomplete Readiness Semantics

The gate treated three different questions too loosely:

- **Evidence relevance:** does the evidence contain the implementation needed for this request?
- **Candidate completeness:** does the candidate directly answer the original request?
- **Grounding:** does the evidence support the candidate's factual claims?

A candidate can be grounded and still be a non-answer. Here, statements about `package.json` were mostly supported, while the actual registry question remained unanswered.

The `answerable` score of `0.530` barely passed the threshold. Raising the threshold to `0.75` would have rejected this candidate, but would not have told Qwen where to look next.

## Contributing Behavior

The system prompt allowed the model to state missing information, and retry feedback only said to inspect the project. Neither instructed the discovery process to resolve an unfamiliar project term before asking the user for a path.

The trace supports this as a contributing behavior. It does not establish the prompt as the primary cause.

## Lessons

- Directory listings and configuration files are not automatically implementation evidence.
- Grounded statements and complete answers are separate properties.
- A polite clarification request can still be a non-answer.
- Ask the user only for information that cannot be discovered from the project.
- Use content search to resolve project terms to code symbols before guessing filenames.
- Calibrate confidence thresholds with multiple traces; a threshold alone cannot establish relevance.
- Both the coding model and classifier need relevant source evidence to understand local implementation details.

## Next Requirement

[Step 2.5.2: Targeted Discovery and Answer Completeness](../steps/step2.5.2.md) defines the fix.
