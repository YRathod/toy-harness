# BUG-002: Input Specification Accepted as an Implementation Target

**Status:** Open
**Observed in:** `runs/plan_ready_fix_logs.txt`
**Related:** BUG-001, plan-quality false positives

## Problem

During the `plan_ready` run, Qwen submitted a plan that listed `temp/bug1.txt` under `changes`, even though it was the input specification. The plan also invented `RoutingDecision.plan: boolean` instead of extending `TaskType` with `"plan"` and omitted parts of the routing change.

Sarvam accepted the plan with `plan_complete=0.818` and `grounded=0.880`. The harness entered `implement` and applied the incorrect interface edit.

## Evidence

The submitted plan included (`runs/plan_ready_fix_logs.txt:668-685`):

```json
{
  "changes": [
    {
      "file": "src/discovery.ts",
      "work": [
        "export interface RoutingDecision { ... plan: boolean; requiresCurrentCode: boolean; }"
      ]
    },
    {
      "file": "temp/bug1.txt",
      "work": [
        "Add a read-only implementation-plan path that distinguishes documentation from current-code evidence."
      ]
    }
  ]
}
```

The actual requirement is defined in `temp/bug1.txt`:

- Extend `TaskType` with `"plan"`.
- Add `requiresCurrentCode` to `RoutingDecision`.
- Update the existing Sarvam routing request with both fields.
- Modify `src/discovery.ts`, not the input specification.

## Expected

The harness should distinguish evidence provenance before accepting a plan:

```text
temp/bug1.txt    → specification evidence
src/discovery.ts → implementation evidence and valid edit target
```

A plan that modifies specification evidence, invents requirement-incompatible fields, or omits required routing work should be rejected before implementation.

## Actual

The input specification and implementation file were both recorded as `kind: "source"`. The plan schema accepted any path under `changes`, and generic classifier scores authorized the transition without a deterministic target or requirement check.

The first semantic divergence came from Qwen's plan. The classifier and harness then failed to reject it.

## Root Causes

1. **Missing evidence roles:** successful reads do not distinguish specification, implementation, and supporting artifacts.
2. **Unconstrained plan targets:** `plan_ready.changes` has no harness rule excluding input/specification paths.
3. **Generic plan criteria:** completeness and grounding do not explicitly reject specification edits, invented fields, missing `TaskType` work, or missing routing-request updates.
4. **Score-only acceptance:** `acceptsPlan()` applies thresholds without a requirement-level checklist.
5. **Incomplete source context:** the classifier received a head-only source excerpt, making full routing-request validation harder.

## Solution

### 1. Tag Evidence by Role

Add harness-derived metadata to `DiscoveryEvidence`:

```ts
role: "specification" | "implementation" | "supporting";
```

Assignment rules:

- **Implementation:** normalized path belongs to `requiredTargets`. This takes precedence over file extension, including when a document is explicitly requested as an edit target.
- **Specification:** input/task documents used to extract requirements and implementation targets.
- **Supporting:** other successful reads that provide additional project context.

Derive roles from successful tool results and harness state, never from model declarations. Evaluate the role after extracting targets from a specification so newly identified implementation files are tagged correctly.

### 2. Validate Plan Targets Before Classification

Intercept invalid plans before calling Sarvam:

- Reject any `changes` entry whose evidence role is `specification`.
- Require implementation evidence for edits to existing required targets.
- Resolve additional existing-file edits through discovery before acceptance.
- Preserve genuine new-file creation when the request introduces a new path.
- Return the rejected path and reason so the model can revise the plan.

The specification remains valid grounding evidence; it is only forbidden as a mutation target unless explicitly requested as one.

### 3. Assess Requirement Coverage Explicitly

Supplement target validation with requirement-level plan checks:

- `TaskType` includes the `"plan"` variant.
- `RoutingDecision` includes `requiresCurrentCode`, not an invented `plan` boolean.
- The existing Sarvam routing request includes both required fields.
- Every requested file is covered, with no specification-only target.
- Verification includes the required project test command.

Provide the relevant routing-request source chunk to the classifier rather than relying only on a head-only excerpt.

### 4. Preserve the Existing Boundary

Keep the current order:

```text
source and target coverage
  → plan_ready exposed
  → deterministic plan-target validation
  → classifier plan completeness and grounding
  → implement
```

Dynamic exposure prevents early submissions. Evidence roles and requirement checks prevent semantically invalid submissions from becoming mutations.

## Why This Fix Works

- **Provenance is explicit:** input requirements and implementation targets no longer share one undifferentiated evidence category.
- **Deterministic rules stop known-invalid targets:** specification paths cannot rely on a high classifier score to become edit targets.
- **Semantic checks cover the actual request:** plan acceptance evaluates required work rather than generic plausibility.
- **Multi-file behavior remains supported:** every existing edit target must have appropriate implementation evidence.
- **Documentation remains useful:** specifications continue to guide extraction and grounding without becoming accidental mutation targets.

## Implementation Plan

1. Add `role` to `DiscoveryEvidence` in `src/discovery.ts`.
2. Assign roles in `src/agent.ts` after target extraction, using normalized paths.
3. Add deterministic plan-target validation before `assessPlan()`.
4. Strengthen plan criteria and supply focused routing-request evidence.
5. Preserve explicit new-file handling and document-requested edit behavior.
6. Update the Step 2.5 discovery specification and learning notes.

## Acceptance Tests

1. A plan containing `temp/bug1.txt` under `changes` is rejected before plan classification.
2. A valid plan targeting only `src/discovery.ts` can proceed after coverage and semantic checks pass.
3. A plan adding `RoutingDecision.plan: boolean` while omitting `TaskType("plan")` or routing-request work is rejected.
4. A document explicitly requested as an edit target is tagged `implementation`, not rejected by extension.
5. Multi-file plans require implementation evidence for every existing edit target.
6. Genuine new-file plans still work without a fake read requirement.
7. Early `plan_ready` exposure and fallback rejection behavior remains intact.

## Non-Goals

- Hardcoding `temp/bug1.txt` or `src/discovery.ts` as universal rules.
- Treating every Markdown or text document as read-only regardless of user intent.
- Removing specification evidence from classifier context.
- Replacing semantic plan assessment with path checks alone.
