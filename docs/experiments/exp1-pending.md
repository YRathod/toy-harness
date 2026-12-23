# Experiment 1: Classifier Calibration Memory

**Status:** Pending

## Problem

In `run/step2.5.2_2.txt`, targeted discovery added `src/agent.ts` after the first rejected candidate. The next three assessments used the same evidence, but their scores changed as Qwen reworded its answer.

This shows that readiness scores are classifier judgments, not direct measurements of evidence quality. The classifier needs stable examples of what constitutes relevant evidence, a complete answer, and supported claims.

## Hypothesis

A small set of human-reviewed, concept-specific calibration examples will make Sarvam's readiness decisions more consistent and reduce unnecessary candidate retries.

## Calibration Records

Convert useful traces into compact examples rather than replaying full conversations:

```json
{
  "id": "tool-registry-config-only",
  "concept": "tool-registry",
  "taskType": "explain",
  "evidenceSummary": "Only package.json and tsconfig.json inspected",
  "candidateSummary": "Asks which configuration file to inspect",
  "expected": {
    "evidenceRelevant": false,
    "candidateComplete": false,
    "grounded": true,
    "clarify": false
  },
  "priorScores": {
    "evidenceRelevant": 0.362,
    "candidateComplete": 0.600,
    "grounded": 0.891,
    "clarify": 0.102
  },
  "source": "run/step2.5.2_2.txt:444"
}
```

`expected` contains the reviewed label. `priorScores` preserves the earlier classifier judgment for comparison; it is not ground truth.

## Proposed Flow

```text
Current question + current evidence + candidate
                    +
2–3 reviewed calibration examples for the same concept/task
                    ↓
                 Sarvam
                    ↓
       Current readiness probabilities
                    ↓
             Existing 0.75 gate
```

1. Start with examples from the four assessments in [Learning 2.5.2](../learning/learning2.5.2.md).
2. Review and assign expected labels before using an example.
3. Retrieve at most three short examples matching the current concept and task type.
4. Pass them in a separate `calibrationExamples` classifier field.
5. Log the selected example IDs with every assessment.
6. Keep the existing acceptance gate unchanged during the first comparison.

## Boundaries

- Only current-run tool results may populate `evidence` or support project-specific claims.
- Calibration examples guide judgment; they cannot satisfy current evidence requirements.
- Store concise summaries instead of full transcripts or answers.
- Raw acceptance by the previous classifier does not automatically make a candidate a positive example.
- When no reviewed example matches, run the existing classifier without calibration examples.

## Evaluation

Replay the four recorded candidates with and without calibration examples. Review their expected labels independently of the original classifier decisions.

Measure:

- Agreement with the reviewed labels.
- Variation in `evidence_relevant` when evidence is unchanged and only candidate wording changes.
- Candidate retry count and token usage on repeated tasks.
- Unsupported claims or non-answers accepted by the gate.

Keep the original trace as the baseline. Promote the approach only when repeated runs show more consistent decisions without weakening current-evidence requirements.
