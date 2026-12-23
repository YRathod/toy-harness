# Learning 2.5.2: Four Readiness Assessments

## Context

The trace `run/step2.5.2_2.txt` asked:

```text
explain how tool registry work in this project?
```

Sarvam assessed four candidates using evidence relevance, candidate completeness, grounding, and clarification. Acceptance required the first three scores to be at least `0.75` and clarification to remain below `0.50`.

## Inputs and Outputs

| Iteration | Evidence and candidate input | Relevance | Complete | Grounded | Gate output |
|---|---|---:|---:|---:|---|
| 1 | Root listing, `package.json`, and `tsconfig.json`; candidate offered further inspection instead of answering | 0.362 | 0.600 | 0.891 | Reject |
| 2 | Added content-search results and `src/agent.ts`; candidate explained the registry `Map` | 0.695 | 0.798 | 0.862 | Reject: relevance |
| 3 | Same evidence; candidate supplied a longer implementation explanation | 0.803 | 0.770 | 0.656 | Reject: grounding |
| 4 | Same evidence; candidate revised the explanation again | 0.795 | 0.767 | 0.811 | Accept |

Clarification stayed between `0.102` and `0.114`, so it did not drive any rejection. The score outputs are recorded at `run/step2.5.2_2.txt:444`, `:1272`, `:1509`, and `:1754`.

## What Actually Improved

The largest evidence improvement occurred between iterations 1 and 2:

```text
Configuration-only evidence
    → search_files("tool registry")
    → read_file("src/agent.ts")
    → implementation evidence
```

After iteration 2, no new evidence was added. Later score changes came from revised candidates and classifier judgments over the same evidence.

The classifier receives the candidate and evidence in the same assessment context. Therefore, a change in `evidence_relevant` does not prove that the underlying evidence changed.

## Lessons

- Grounding alone is insufficient: iteration 1 had high grounding but poor relevance and completeness.
- A relevant source file is more valuable than additional configuration guesses.
- More detail does not guarantee grounding: iteration 3 became more detailed while grounding fell to `0.656`.
- Numeric score movement is not the same as evidence refinement.
- The final candidate passed the configured gate; that borderline acceptance is not automatically a high-quality reference answer.
- Historical probabilities are weak information. Human-reviewed outcomes should become calibration labels.
- Retry feedback should name the failed dimension instead of repeating generic search instructions after discovery has succeeded.

## Next Experiment

[Experiment 1](../experiments/exp1-pending.md) tests concept-specific calibration examples while keeping them separate from current-run evidence.
