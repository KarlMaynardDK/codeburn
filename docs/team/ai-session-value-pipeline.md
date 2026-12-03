# AI Session Value Pipeline: Design Sketch

Goal: for each AI chat/agent session, produce *purpose*, *business process*, *work done*, and an *estimated human-hours equivalent*, cheaply and locally, in a way that can be audited.

Principle: **measure what can be measured, classify what must be understood, and keep the hours conversion in a table you own.**

---

## 1. Pipeline

```
raw session file
   │
   ▼
[1 Normalize]  → common event model (tool-agnostic)
   │
   ├──▶ [2 Metrics]        deterministic counts (no ML)
   │
   ├──▶ [3 Classify]       purpose + process (embeddings + kNN)
   │         │
   │         └─ low confidence ─▶ [3b LLM fallback, constrained JSON]
   │
   ├──▶ [4 Complexity]     rules first, LLM only if ambiguous
   │
   ▼
[5 Estimate]   deliverables × calibration table → hours (low / likely / high)
   │
   ▼
[6 Record]     one JSON row per session → store / dashboard
```

Each stage writes its output next to the previous one, so any stage can be re-run without redoing the earlier ones (e.g. change the calibration table and recompute hours only).

---

## 2. Stage 1: Normalize

Every AI tool has its own session format. Write one small adapter per tool that emits the same event list:

```json
{
  "session_id": "string",
  "tool": "claude-code | cursor | copilot | chat | ...",
  "started_at": "ISO-8601",
  "ended_at": "ISO-8601",
  "events": [
    { "t": "ISO-8601", "role": "user|assistant|tool", "kind": "message|tool_call|tool_result",
      "text": "string?", "tool_name": "string?", "args": {}, "ok": true, "tokens": 0 }
  ]
}
```

Everything downstream only sees this shape. Adding a new tool = adding one adapter.

---

## 3. Stage 2: Metrics (no ML)

| Metric | How | Why it matters |
|---|---|---|
| `duration_active_min` | Sum of gaps between events, ignoring gaps > N min (e.g. 10) | Wall-clock is misleading; idle time isn't effort |
| `user_turns` | Count of user messages | Rough proxy for steering effort |
| `tokens_in / tokens_out` | From events | Cost, and output volume |
| `files_created / files_modified` | Distinct paths from write/edit tool calls | Primary deliverable signal for code/docs |
| `lines_added / lines_removed` | From diffs if available | Size of change |
| `commands_run` / `commands_failed` | Shell/tool calls and `ok` flag | Iteration and dead ends |
| `tests_run / tests_passed_final` | Detect test commands and final result | Evidence the work actually worked |
| `commits` / `mrs_linked` | From git tool calls or repo cross-reference | Strongest "it shipped" signal |
| `docs_produced` | Writes to doc-type files (md, docx, pdf, etc.) | Non-code deliverables |
| `web_lookups` | Search/fetch calls | Research effort |
| `ended_with_deliverable` | Last N events include a write/commit/export vs. only prose | Separates work from Q&A |
| `retry_ratio` | Repeated edits to the same file / total edits | Churn: AI effort a human wouldn't have needed |

Output: one flat `metrics` object per session.

---

## 4. Stage 3: Classify purpose and process

### 4.1 Taxonomy (define before building; keep it small)

**Purpose** (what the session was for), for example:
`new_feature`, `bug_fix`, `refactor`, `code_review`, `spec_or_design`, `documentation`, `data_analysis`, `research`, `ops_or_devops`, `support_case`, `q_and_a`, `other`

**Business process** (which part of the business it served), for example:
`software_delivery`, `customer_support`, `sales_marketing`, `finance_admin`, `hr_people`, `infrastructure`, `compliance_legal`, `internal_tooling`, `other`

Rules for the taxonomy:
- Mutually exclusive, 8 to 15 values per axis.
- Include `other`, and review what lands there monthly.
- Version it (`taxonomy_version`) so old results stay interpretable.

### 4.2 Classifier: embeddings + kNN

1. Build the **classification text** per session, kept short (~500 tokens):
   - first user message
   - last user message
   - top tool names used (with counts)
   - paths/extensions of files touched (e.g. `*.py`, `*.md`, `*.sql`)
2. Embed it with a small local embedding model.
3. Compare against a **labelled example set** (see section 8). Take the k nearest (k ≈ 5) and vote, weighted by similarity.
4. Output `purpose`, `process`, and `confidence` (vote share × mean similarity).

### 4.3 LLM fallback (only when needed)

If `confidence < threshold`, send the same classification text to a small local LLM with:
- the taxonomy as an enum
- **constrained JSON output** (grammar / schema-enforced decoding)
- 3 to 5 few-shot examples from the nearest neighbours

Log which sessions needed the fallback. They are the best candidates to label next.

---

## 5. Stage 4: Complexity tier

Tiers: `S` (trivial), `M` (routine), `L` (substantial), `XL` (major).

**Rules first** (cheap, explainable), e.g.:

```
score = 0
score += band(files_modified, [1, 4, 10])          # 0..3
score += band(lines_added + lines_removed, [50, 300, 1000])
score += 1 if tests_run > 0 else 0
score += 1 if multi-language or multi-component
score += 1 if web_lookups > 5          # research component
tier = S if score<=1; M if <=3; L if <=5; else XL
```

**LLM only for ambiguity**: when the rule score sits on a tier boundary, or the session is non-code (docs, analysis, research) where file counts say little, ask the small model for a tier with a one-line justification (constrained to the 4 values).

Store both `tier` and `tier_source` (`rules` or `llm`) so you can audit.

---

## 6. Stage 5: Estimate human hours

Do not ask a model for hours. Compute them from a table.

### 6.1 Deliverable extraction

From metrics, derive a list of deliverables per session, e.g.:

```
deliverables = [
  { type: "code_change", tier: "M", count: 1 },
  { type: "document",    tier: "S", count: 2 },
  { type: "analysis",    tier: "L", count: 1 }
]
```

Mapping rules are deterministic: code files + diffs → `code_change`; doc writes → `document`; heavy web lookups + final prose → `research_summary`; and so on.

### 6.2 Calibration table (owned by you, versioned)

Hours for a competent human to produce one deliverable of that type and tier. Illustrative placeholders only, replace with your own:

| Deliverable | S | M | L | XL |
|---|---|---|---|---|
| code_change | 0.5 | 2 | 6 | 16 |
| bug_fix | 0.5 | 1.5 | 4 | 10 |
| document | 0.5 | 2 | 5 | 12 |
| analysis | 1 | 3 | 8 | 20 |
| research_summary | 1 | 2 | 5 | 10 |
| q_and_a | 0.1 | 0.25 | 0.5 | 1 |

### 6.3 Formula

```
likely = Σ (count × table[type][tier])
low    = likely × 0.6
high   = likely × 1.6
```

Apply adjustments only where justified by data:
- `ended_with_deliverable = false` → multiply by e.g. 0.3 (work didn't land)
- tests ran and passed → no change; tests failed at end → multiply by 0.7
- very high `retry_ratio` → do **not** reduce human hours (that's AI churn, not human effort), but flag it for AI-efficiency reporting

Always report a **range**, never a single number.

### 6.4 Derived values

```
ai_active_hours   = duration_active_min / 60
leverage          = likely / ai_active_hours        # human-hours per AI-hour
```

Be careful presenting `leverage`: it only makes sense on sessions that ended with a deliverable.

---

## 7. Output record (one per session)

```json
{
  "session_id": "…",
  "tool": "…",
  "taxonomy_version": 1,
  "calibration_version": 1,
  "purpose": "bug_fix",
  "process": "software_delivery",
  "classification_confidence": 0.82,
  "classification_source": "knn | llm",
  "tier": "M",
  "tier_source": "rules | llm",
  "metrics": { "…": "…" },
  "deliverables": [ { "type": "bug_fix", "tier": "M", "count": 1 } ],
  "human_hours": { "low": 0.9, "likely": 1.5, "high": 2.4 },
  "ai_active_hours": 0.4,
  "ended_with_deliverable": true,
  "flags": ["high_retry_ratio"]
}
```

Keep `taxonomy_version` and `calibration_version` on every record so a recalibration never silently mixes with old results.

---

## 8. Calibration and validation (the part that makes the numbers defensible)

1. **Sample** ~50 sessions spread across tools, purposes and tiers.
2. A person who knows the work estimates **how long it would have taken without AI** (give low / likely / high). Do it blind to the pipeline's output.
3. Use a strong model (e.g. Claude) plus a human spot-check to **label purpose and process** for 300 to 500 sessions. This is the kNN example set and the test set.
4. Compare pipeline vs. human estimates. Adjust the calibration table until the median error is acceptable (e.g. within ±30%).
5. **Re-check quarterly**: re-sample about 20 sessions, since tools and usage patterns drift.

Track these health metrics:
- classification accuracy on a held-out labelled set
- % of sessions hitting the LLM fallback
- median and spread of (pipeline estimate ÷ human estimate)

---

## 9. Known pitfalls

- **Activity ≠ value.** A long session full of retries is not more valuable than a short clean one. Estimate from the deliverable, not from the effort spent.
- **Q&A and exploration sessions** produce little measurable output; don't force a large hours number onto them. `q_and_a` and `research_summary` need their own small values.
- **Double counting.** Several sessions can contribute to one piece of work (e.g. one feature across five sessions). Link to a commit/MR/case id where possible and count the deliverable once.
- **Counterfactual realism.** "A human would have needed 16h" assumes they'd have done the same scope. Treat the table as a consistent yardstick for comparison over time, not an accounting figure.
- **Privacy.** Session files contain code and customer data. Keep processing local and store only metrics and labels, not raw text, in the results store.

---

## 10. Build order

1. One adapter + the metrics stage for your most-used tool. Print a table; sanity-check against sessions you remember.
2. Define the taxonomy; label ~300 sessions.
3. Embeddings + kNN classifier; measure accuracy on a held-out set.
4. Complexity rules; look at where they disagree with your gut.
5. Calibration table from the 50-session human sample; produce ranges.
6. Add the LLM fallback only if kNN confidence is often too low.
7. Add more tool adapters; build the reporting view.

Steps 1 to 5 need no LLM at all.
