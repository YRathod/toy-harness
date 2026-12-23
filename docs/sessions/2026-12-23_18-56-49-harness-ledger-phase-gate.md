# Session: Discovery Phase Gate and Harness Ledger

Timestamp: 2026-12-23 18:56:49 local
Status: ✅ Root cause confirmed; fix specifications completed

## Completed

- [x] Reviewed `runs/log1.analysis.md` and the underlying `run/log1.md` trace.
- [x] Applied 5-whys analysis to the premature `discover` → `implement` transition.
- [x] Confirmed that `completion.text` is passed to `DiscoveryGate.assess()` as `candidateAnswer`.
- [x] Confirmed that candidate-aware `evidence_relevant` increased from `0.554` to `0.843` without new evidence.
- [x] Confirmed that the transition at `src/agent.ts:111-120` uses relevance alone and ignores low `candidate_complete` for phase authorization.
- [x] Reviewed `src/ab-eval.ts`: variant B contains prompt/classifier mitigations and regression scenarios, but no deterministic target-read guard.
- [x] Defined the common goal: complete the original request using verified evidence.
- [x] Defined separate roles: evidence proves discovery readiness; the candidate is evaluated for completeness and grounding against evidence.
- [x] Applied inversion analysis to unsupported read, mutation, verification, stale-evidence, and incomplete-candidate claims.
- [x] Designed a simple harness ledger based on successful tool executions.
- [x] Decided to defer documentation/implementation evidence reclassification as unnecessary for the first fix.
- [x] Created `temp/fix-premature-phase-transition.md`.
- [x] Created `temp/harness-ledger-alignment-spec.md`.

## Root Cause

The harness uses candidate-influenced probabilistic relevance as the sole authorization to enable implementation tools. It lacks a deterministic requirement that all required implementation targets have been read successfully.

In the logged failure, the candidate claimed or implied implementation readiness while evidence contained only `temp/bug1.txt`; `src/discovery.ts` remained unread. Candidate prose must not create evidence or unlock implementation.

## Harness Ledger Design

```ts
interface HarnessLedger {
  filesRead: Set<string>;
  mutationVersion: number;
  verifiedVersion: number;
  evidence: DiscoveryEvidence[];
}
```

The harness updates this ledger only after successful tool execution:

- Successful `read_file` adds a normalized path to `filesRead`.
- Successful edits and writes increment `mutationVersion`.
- Successful current tests set `verifiedVersion = mutationVersion`.
- Candidate responses never modify ledger state.

## Required Phase Gate

Both transition paths at `src/agent.ts:111-120` and `src/agent.ts:226-233` must enforce:

```text
Discovery complete = all required targets read + evidence-only relevance
```

For the first pass:

1. Read the requested task file, such as `temp/bug1.txt`.
2. Extract required implementation targets, such as `src/discovery.ts`.
3. Require every target in `ledger.filesRead` before entering `implement`.
4. Use `assessEvidence()` for phase authorization so `candidateAnswer` cannot affect the relevance used to unlock writes.

Candidate completeness, grounding, and clarification remain separate answer-quality checks. Mutation and current verification remain separate change-completion checks.

## Next

- [ ] Implement the harness ledger in `src/agent.ts`.
- [ ] Add required-target extraction and normalized path tracking.
- [ ] Apply target coverage and evidence-only relevance to both phase-transition branches.
- [ ] Add regressions in `src/agent-tests.ts` for unsupported read claims and the `0.554 → 0.843` score flip.
- [ ] Verify that failed reads do not satisfy target coverage.
- [ ] Run the project build, tests, and the original `temp/bug1.txt` scenario end to end.
