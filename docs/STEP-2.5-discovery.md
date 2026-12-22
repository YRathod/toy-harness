# Step 2.5: Internal Discovery

Status: **implemented**, with mocked classifier tests and an end-to-end local Qwen run using a Sarvam protocol stub.

## First Principle

An empty `toolCalls` array produces a candidate answer. A project-specific candidate becomes final only after the harness establishes that relevant evidence supports it.

## Architecture

```text
user request
    ↓
Sarvam route: general / project / unclear
    ↓
Qwen coding loop ↔ tool calls
    ↓
successful results → evidence
    ↓
Qwen candidate answer
    ↓
Sarvam readiness: answerable / grounded / clarify
    ↓
answer / inspect more / clarify / bounded fallback
```

Qwen remains the coding model. Sarvam Prism makes routing and readiness decisions; it does not replace the agent loop or execute tools.

## Components

- `src/sarvam-provider.ts`: implements the Sarvam System One transport and typed response parsing.
- `src/discovery.ts`: builds selective classifier contexts and interprets routing and readiness answers.
- `src/agent.ts`: runs the Qwen loop, collects evidence, and controls discovery transitions.
- `src/cli.ts`: injects `QwenProvider` and `SarvamProvider` into the agent.
- `src/types.ts`: defines provider interfaces, allowing mocked providers in tests.

## 1. Routing

Before calling Qwen, `DiscoveryGate.route()` asks Sarvam for one `choice`:

- `general`: general programming knowledge is sufficient.
- `project`: the request requires inspecting or changing this project.
- `unclear`: Qwen should ask one concise clarifying question.

The routing context contains the current question and at most four recent non-empty user/assistant messages. Each recent message is limited to 1,500 characters.

## 2. Evidence Collection

The existing Qwen tool loop remains intact. Every successful tool result adds:

```ts
interface DiscoveryEvidence {
  tool: string;
  target: string;
  excerpt: string;
}
```

Failed calls are returned to Qwen but excluded from evidence. Each excerpt is limited to 2,000 characters. Readiness assessment uses the latest eight evidence items and at most 4,000 characters of the candidate answer.

The full Qwen conversation is still retained. Selective context currently applies to classifier calls; Step 4 addresses Qwen history truncation and compaction.

## 3. Readiness Gate

For a project request with no evidence, the harness immediately requests another discovery round without making a readiness classification.

With evidence, Sarvam receives three `bool` questions:

- `answerable`: can the evidence answer the original request completely?
- `grounded`: does the evidence support every project-specific claim in the candidate?
- `clarify`: must the user resolve ambiguous intent?

The default threshold is `0.5`:

```text
clarify ≥ 0.5                                  → ask a clarifying question
clarify < 0.5 and answerable ≥ 0.5 and grounded ≥ 0.5 → accept the answer
otherwise                                      → inspect more
```

General answers return directly from the Qwen loop without project evidence checks.

## 4. Retry and Stop Conditions

A rejected candidate adds internal feedback asking Qwen to inspect the actual project and avoid another generic answer.

The default is two discovery retries. At the limit, Qwen receives a text-only request to summarize supported findings and identify unresolved parts. Clarification responses also run without tool specifications.

## 5. Provider Configuration

`SarvamProvider` uses:

- Model: `sarvam-prism`
- Default endpoint: `https://api.sarvam.ai/v2/systemone`
- Authentication: `SARVAM_API_KEY` in the `api-subscription-key` header
- Optional endpoint override: `SARVAM_BASE_URL`

Example in PowerShell:

```powershell
$env:SARVAM_API_KEY = "<your-key>"
npm run build
node dist/cli.js "How does the tool registry work?"
```

With the live provider, the current question, selected recent messages, candidate answer, and tool excerpts are sent to Sarvam.

## Logging

The CLI exposes every model and classifier interaction:

```text
[harness → classifier]
[classifier → harness]
[discovery] route=project confidence=...
[discovery] answerable=... grounded=... clarify=...
[discovery] status=answer|inspect_more|clarify|limit_reached
[harness → model]
[model → harness]
[harness → tool]
[tool → harness]
```

## Verification

`npm test` covers:

- General questions without project inspection
- Missing and insufficient evidence retries
- Initial and post-discovery clarification
- Failed reads excluded from evidence
- Discovery limits and text-only fallback
- Sarvam URL, authentication header, `bool`→`noul` mapping, and response parsing

Result: **11 passed, 0 failed**.

The real CLI and local Qwen also completed a `read_file` task against a local Sarvam protocol stub. This verified the full wiring; the stub always accepted readiness, so it did not measure classification quality. A live Sarvam API call has not been made.

## Next Step

Step 3 adds approval gates for `write_file`, `edit_file`, and `bash`, plus step and token budgets.
