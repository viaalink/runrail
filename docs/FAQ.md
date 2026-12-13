<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail Frequently Asked Questions (Q&A)

Practical answers for engineers, product owners, and auditors on how to handle workflow changes, in-flight approvals, consent updates, host code upgrades, offline verification, and ODRL 2.2 integration.

---

## The 4-Piece Mental Model: Flowables + `*.runrail.json`

The simplest way to picture Runrail: your normal code components are small, reusable **flowables** (registered in your Host Catalog), and **`<name>.runrail.json`** is the declarative wiring contract that stitches them together with static safety checks and human gates.

First-time readers often open a workflow file (recommended filename `<name>.runrail.json`; bare `runrail.json` is reserved for optional repo config, and filenames are strictly non-normative and never hashed) and ask: *"Why does this feel empty? Is it the contract, the options, the code, or the data that went into the code?"*

| Question | Inside `*.runrail.json`? | Where It Actually Lives |
|---|---|---|
| **The Contract?** | **YES** | `*.runrail.json` **is** the execution contract stitching your flowables together: which steps exist, how they wire together, risk tiers (`T0`-`T3`), human approval gates (`await`), loop bounds, locks, and success assertions (`deliver`). *(Legal/rights policies such as W3C ODRL 2.2 sit beside it as separate JSON-LD documents.)* |
| **The Options?** | **YES (non-secret options only)** | Static step options live in `*.runrail.json` (`config`, `configExpr`, `retries`, `timeoutMs`, `onError`, `lock`, `needs`, `maxTurns`, `limit`) plus declared `env` option schemas (names, types, choices, non-secret defaults). Secret values are forbidden in workflow files (`secret_default`). |
| **The Code (Flowables)?** | **NO (only the name `kind`)** | Lives in your real TypeScript, Kotlin, Go, or Python codebase (**Flowables / Host Catalog**). `*.runrail.json` only points to a flowable by capability name (such as `"mail.send_consent_request"`), never embeds imperative code. |
| **The Data that went into the Code?** | **NO** | Live inputs (`params`, `env`, human `resume(answer)`) are supplied at runtime, held minimally while paused in **`Suspension`**, and recorded with SHA-256 hashes (and redacted secrets) in **`TraceRecord`**. |

```text
1. Flowables (Catalog) = Reusable Code Components   (build version stamped into TraceEvent.executor)
2. *.runrail.json      = Contract + Static Options  (stitches flowables together -> documentDigest)
3. Inputs/Suspension   = Live Data & Pause State    (redacted pins while waiting for a human)
4. TraceRecord         = Proof of What Actually Ran (outputs, approver, hash chain -> traceDigest)
```

Keeping imperative code and live run data **out** of `*.runrail.json` is intentional: nobody can smuggle hidden side effects into the workflow file, Phase 1 can statically prove every approval gate before step 1, and one immutable workflow file can safely run thousands of times across different inputs, people, and languages.

For example, this single line in a `*.runrail.json` file looks sparse, yet it does three important jobs at once:

```json
{ "id": "send_request", "type": "host", "kind": "mail.send_consent_request", "trust": "T2" }
```

1. **Binds** this slot in the graph to the host function registered under `"mail.send_consent_request"`.
2. **Enforces a `T2` risk floor** so Phase 1 statically rejects the whole flow unless an allowlisted human `await` is wired into its approval port.
3. **Hashes** the step's position, risk tier, and upstream wires into `documentDigest` so nobody can swap it out while a human is paused.

---

## Quick Cheat Sheet: What Changed? How to Solve It

| Situation | Does the Audit Hash Break? | How to Solve It |
|---|---|---|
| A step in `*.runrail.json` changes **after** past runs finished | **No** (for old traces verified against their original flow) | Archive every workflow file content-addressed by `documentDigest` (`flows/<digest>.runrail.json`) and bundle it in downloadable contracts. |
| A step in `*.runrail.json` changes **while a person is paused (`Suspended`)** | **Yes, by design** (`document_digest_mismatch` on resume) | Pin in-flight cases to their starting `documentDigest` for safe refactors, or cancel and re-ask if the change alters what the person is agreeing to. |
| Only `layout`, `description`, `version` integer, or `trigger` changes | **No** (excluded from `documentDigest`) | Deploy freely; open suspensions keep resuming normally. |
| Consent is revoked, or article/document text changes after agreement | **No** (never mutate past traces or policies) | Start a **new** Runrail run and emit a superseding policy (`dct:replaces` in ODRL 2.2) plus a new signed `TraceRecord`. |
| Host executor code ("flowables") gets a bug fix or refactor | **No** (`documentDigest` covers the graph, not host code) | Stamp `ExecutorDescriptor.version` (semver or git SHA) so `TraceEvent.executor` records which build ran; bump `schemaId` (`@1` -> `@2`) on breaking payload changes. |
| Someone clicks an approval link twice or replays a spent approval | **Blocked safely** (`suspension_already_used`) | Always wire an atomic `consumeSuspension` hook; zero steps execute on replay, and denials (`{ approved: false }`) spend the suspension too. |

---

## Q&A: Handling Real-World Changes

### Q1. If a step in `*.runrail.json` changes after a past run finished, does the audit hash break?

**No, as long as you verify past runs against the flow version that actually ran.**

Every `TraceRecord` embeds `trace.documentDigest` (the Merkle SHA-256 hash of the exact workflow graph that executed) and hash-chains every step (`eventDigest` -> `traceDigest`) on top of it:
- `verifyTrace(oldTrace)` and your host signature check (such as Ed25519 over `oldTrace.traceDigest`) verify the historical trace by themselves, without needing the newer flow.
- `replayFlow(newFlow, oldTrace)` intentionally returns `digestMatch: false` (`document_digest_mismatch`). That is a security property, not a bug: it proves the historical run executed `oldFlow`, not `newFlow`.

**How to solve it:**
1. Never overwrite historical flow definitions in place. Store every deployed workflow file immutably keyed by its `documentDigest` (for example `flows/<documentDigest>.runrail.json`).
2. When exporting a downloadable audit record or consent contract for a counterparty, bundle the exact workflow JSON alongside the signed `TraceRecord` (and any ODRL policies).
3. Years later, any third party can run `verifyTrace(recordedTrace)` and `replayFlow(recordedFlow, recordedTrace)` completely offline, regardless of how many newer flow versions you have deployed since.

---

### Q2. What happens if a step in `*.runrail.json` changes while a person is paused (`Suspended`) waiting to approve?

**Runrail refuses `resumeFlow(newFlow, oldSuspension)` with `document_digest_mismatch` and runs zero steps.**

This prevents a bait-and-switch where a person receives an approval link for flow A, and someone silently adds an extra publishing or write step before the person clicks Approve.

**How to solve it:**
1. **Safe internal refactor (same meaning for the approving person):** Record `flowDocumentDigest` on every open case. When resuming an in-flight case, load its original immutable `flows/<flowDocumentDigest>.runrail.json` so the case finishes cleanly on the graph it started on, while new cases start on the updated workflow file.
2. **Meaning changed for the approving person** (for example, a new destination, different wording, or new external side effect): Invalidate or withdraw the open suspension and send a fresh request under the new flow, because the person has not approved the new behavior.
3. **Cosmetic edits only:** Per [`spec/v1/CANONICALIZATION.md`](../spec/v1/CANONICALIZATION.md), `layout`, `description`, `version` integer, and `trigger` are excluded from `documentDigest`. Moving canvas boxes or editing descriptions never invalidates open suspensions.

---

### Q3. How do we deal with consent changes, revocations, or edits to an approved article/document?

**Treat every trace and every policy as append-only historical evidence. Never mutate or delete an old record.**

**How to solve it:**
1. **Content-address what was approved:** Hash the exact document state the person reviewed (for example, in an ODRL 2.2 publication-consent flow, hash the entire article `sha256-<A>` and bind the person's passages via `partOf` to that exact hash). If one word or link changes anywhere in the article, the old `Agreement` stops matching and your publish gate blocks automatically.
2. **Text changed -> run a new flow:** Start a new Runrail run for the new document hash. When approved, emit a new ODRL `Agreement` with `dct:replaces` pointing to the prior policy, backed by a new signed `TraceRecord`.
3. **Person revokes consent -> run the revoke flow:** Execute a dedicated revoke Runrail flow that records an ODRL `Assertion` containing a `Prohibition` (`dct:replaces` the prior `Agreement`) plus a new signed `TraceRecord`, and take the content offline immediately.
4. **Result:** The entire chain of events (`Request` -> `Offer` -> `Agreement` -> `Assertion/Prohibition` or superseding `Agreement`) remains intact and independently verifiable.

---

### Q4. What if our host executor code ("flowables") changes or gets a bug fix?

**Changing host code does NOT change `documentDigest`, does NOT invalidate open suspensions, and does NOT break offline replay.**

`documentDigest` hashes the declarative workflow graph (`*.runrail.json`), not the TypeScript, Kotlin, Go, or Python source code inside your host executors. Offline `replayFlow()` never re-invokes live host code: it verifies every recorded host output against its `outcome.digest` and re-evaluates pure `expr` nodes deterministically.

**How to solve it cleanly for audits and upgrades:**
1. **Stamp the executor version into every trace:** Set `ExecutorDescriptor.version` (for example your app release tag or git commit SHA) and optionally return `executor.digest` (and `executor.model` if applicable). Per [`spec/v1/SEMANTICS.md`](../spec/v1/SEMANTICS.md) §8.3, Runrail records `TraceEvent.executor` inside the SHA-256 hash chain so auditors always know *which exact code build* produced each historical step.
2. **Version breaking payload schemas:** If a host code change alters the shape of a port's input or output incompatibly, bump the nominal `schemaId` (`ArticlePart@1` -> `ArticlePart@2`) instead of changing `@1` in place. Old flows stay typed against `@1`, new flows use `@2`, and static validation catches mismatches before step 1.
3. **Preserve backward-compatible resume inputs for in-flight cases:** If an in-flight suspension pins an output from an earlier step, keep downstream executors able to read the `@1` pinned shape until in-flight cases finish (or pin the flow to `@1` while new runs start on `@2`).

---

### Q5. What if a person clicks an approval link twice, or someone replays an old approval?

**Runrail rejects the second attempt with `suspension_already_used` and executes zero steps.**

- Every `Suspension` carries a unique `suspensionId` covered by `suspensionDigest` and the host's HMAC/signature.
- For any gated flow, Runrail requires both an authenticated suspension (`suspensionSecret` of at least 16 bytes or `verifySuspension`) and an atomic single-use `consumeSuspension` hook before the first node even starts.
- **Denials are also single-use:** Submitting `{ approved: false }` consumes the suspension and settles the gated action as `Skipped:OwnerDenied`. A later replay with `{ approved: true }` is refused, so a "no" can never be flipped into a "yes".
- **Failed pre-checks do not burn the suspension:** If a resume is refused for an earlier error (such as an invalid answer shape or unauthorized caller), `consumeSuspension` is not called, leaving the legitimate owner able to answer once.

**How to solve it in production:** Back `consumeSuspension` with an atomic check-and-set store (such as a unique primary key insert in SQLite/Postgres or an atomic KV `create`), returning strict `true` only for the first winner and strict `false` for duplicates.

---

### Q6. Does Runrail need a dedicated database or workflow server?

**No.** Runrail is a zero-dependency, browser-safe and server-safe embeddable library.

- A paused workflow serializes to one small JSON `Suspension` object (holding only minimal downstream `pins` with all secrets scrubbed).
- Store that JSON wherever your app already keeps state (SQLite, Postgres, KV, file on disk, or an encrypted record).
- When the human answers, pass the flow, the stored `Suspension`, and the answer into `resumeFlow()`.

---

### Q7. When can we claim a trace is "tamper-evident" vs. only "edit-detecting"?

Per [`spec/v1/SEMANTICS.md`](../spec/v1/SEMANTICS.md) §7.3:
- An **unsigned, unanchored** trace hash chain detects *partial edits* (changing one event breaks `eventDigest` and `traceDigest`), but an attacker with full write access could recompute the whole chain from scratch.
- To claim **tamper-evidence** (especially for downloaded contracts verified by outside parties), **sign `trace.traceDigest` in the host with an asymmetric key such as Ed25519** (`trace.signature = { alg: "Ed25519", keyId: "ed25519:...", value: "..." }`) and publish the public key at a stable URL, or anchor `traceDigest` in an external append-only log.

---

### Q8. Do we need W3C ODRL 2.2 or RDF/OWL to use Runrail? How do they work together?

**No, ODRL is completely optional.** Runrail's core runs on plain RFC 8785 canonical JSON with zero RDF/OWL dependencies.

When you *do* use W3C ODRL 2.2 (for example, verifiable publication consent or European Data Spaces), they fill complementary layers:
- **ODRL 2.2** states *what* is permitted, prohibited, or required (`Request` -> `Offer` -> `Agreement` -> `Assertion` with `Prohibition`).
- **Runrail** enforces the steps fail-closed and proves *that* human consent and duties actually happened, via a signed hash-chained `TraceRecord`.
- An ODRL evaluator can plug directly behind Runrail's OpenID AuthZEN hooks (`authorizeCall` / `authorizeResume`), and the downloaded contract holds both the ODRL policies and the signed Runrail trace.

See [`docs/ODRL-AND-SEMANTICS.md`](./ODRL-AND-SEMANTICS.md) for the full comparison.

---

### Q9. Is Runrail an AI or agent framework?

**No.** Runrail contains no language model runtime, prompt loop, or generative component.

Its relationship to automated or external callers (scripts, webhooks, MCP servers, or LLMs) is strictly defensive: Runrail treats every proposed workflow as **untrusted input** until Phase 1 static checks prove it has no endless loops, no downgraded risk tiers, and no forged approval wires.

---

### Q10. When should we NOT use Runrail?

- **Ordinary 15-line application functions:** Keep straightforward in-process logic in plain TypeScript, Kotlin, Go, or Python.
- **Massive distributed jobs** requiring thousands of long-running cloud workers across availability zones: use an orchestrator built around a dedicated server cluster (such as Temporal). See [`docs/COMPARISON-AND-ROADMAP.md`](./COMPARISON-AND-ROADMAP.md) for the full trade-off matrix.

---

### Q11. How does our code import/call Runrail, can we generate `*.runrail.json` from code, and how many files does a repo get?

- **How imports and calls work (`Code <-> *.runrail.json`):** `*.runrail.json` is passive JSON data and never imports code. Your leaf modules stay plain code that does not know Runrail exists. One coordinator module imports those leaf functions into `createCatalog`, loads `<name>.runrail.json`, and calls `runFlow()` / `resumeFlow()`. Routes call `runFlow()` / `resumeFlow()` instead of calling `T2`/`T3` side effects directly, so **Runrail becomes the caller** and no route can skip a human gate. Pure read-only helpers can still be imported directly anywhere.
- **Code -> `*.runrail.json` -> Living Diagram:** Use the built-in fluent builder `defineFlow(id, { catalog })` to author workflows in typed code with IDE autocomplete on catalog kinds and node IDs, validate them in memory via `.validate()`, emit deterministic JSON via `.toJson()` into `<name>.runrail.json`, and guard against stale files in CI via `checkContractDrift(built, committedJson)`. Running `runrail mermaid <name.runrail.json>` (`flowToMermaid()`) then renders an always-current visual diagram for inspection with zero side effects.
- **How many `*.runrail.json` files:** **One file per unique auditable contract (lifecycle)** (for example, `publication-consent.runrail.json` and `revoke-consent.runrail.json` = 2 files that run thousands of times for different people and articles). Ordinary helpers stay plain functions.

---

### Q12. Where is `TraceRecord` stored, and should developers worry about memory or I/O?

**Runrail itself does zero disk, database, or network I/O.**

During a run, `TraceRecord` lives in memory and is returned as a plain JSON object by `runFlow()` and `resumeFlow()`. Your host application decides where to persist it (SQLite, Postgres JSONB, file on disk, object storage, or a downloadable contract bundle). For normal workflows (5 to 15 steps with small JSON outputs), a full `TraceRecord` is typically **2 KB to 20 KB** and takes **under 2 ms** to hash in memory.

**Five practical things to watch out for (and how to handle each):**

1. **Passing large blobs through node outputs (main memory/I/O trap):** Every step's `outcome.value` is held in memory, canonicalized, hashed, and carried in `Suspension.priorEvents` while paused. **Rule:** pass references, not megabytes. Store large files (PDFs, audio, images, full articles) in blob/file storage by content hash and return a small summary object (`{ artifactId, sha256, bytes }`).
2. **Huge `forEach` loops in one trace:** Looping over 50,000 items puts 50,000 inner events into one in-memory `TraceRecord`. **Rule:** bound `forEach` with `limit`, chunk batches, or run one Runrail flow per business case (for example, one consent flow per named person).
3. **Process crash mid-run (no built-in WAL):** Because Runrail writes nothing to disk on its own, a hard crash mid-segment loses in-memory progress up to that point. **Rule:** keep unpaused segments short and idempotent, save `Suspension` JSON immediately on `"Suspended"`, and persist `result.trace` immediately when `runFlow()` / `resumeFlow()` returns.
4. **PII and GDPR retention inside long-lived traces:** Runrail automatically scrubs declared `Secret` values, **not** ordinary personal data (names, emails) unless you keep them out of step outputs, and editing a saved trace later breaks its hash chain. **Rule:** emit pseudonymous IDs or hashes instead of raw third-party emails or unnecessary PII, and gzip-compress archived traces (typically 5x to 10x smaller).
5. **Archiving without the flow or signature:** Keep the matching `*.runrail.json` archived by `documentDigest` (so offline `replayFlow()` keeps working) and sign `trace.traceDigest` (for example with Ed25519) when outside parties need tamper-evident verification.
