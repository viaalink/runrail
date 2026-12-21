<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0020: Typed Contract Authoring DSL & `<name>.runrail.json` Convention

- **Status:** Accepted - implemented on `main` in `runrail-ts` and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-14
- **Affects:** `README.md`, `docs/FAQ.md`, `src/protocol.ts`, `src/builder.ts`, Kotlin `RunrailDsl.kt`, Python `reflow/v1/dsl.py`
- **Digest impact:** None. Builders emit standard `runrail-spec/v1` `FlowDefinition` JSON; filenames are never hashed.

## Context

1. **Hand-writing raw JSON becomes noisy above 8 to 10 nodes.** While `runrail-spec/v1` is intentionally a plain JSON IR so any language or auditor can validate and replay it, developers authoring contracts in TypeScript, Kotlin, or Python want editor autocomplete, compile-time port checking, and reusable typed data contracts without abandoning the inspectable JSON contract.
2. **Application code must stay decoupled from Runrail.** Leaf business functions (mailers, database writers, HTTP clients) should remain ordinary functions in the host language, stitched together by one thin coordinator.
3. **Consistent contract filenames simplify editor schema attachment.** Earlier examples used `.flow.json`, which collides with generic JSON tools and does not signal Runrail schema association clearly.

## Decision

1. **Code writes the contract, Git commits the JSON:**
   - Every reference runtime provides an idiomatic, zero-lock-in authoring DSL built around four primitives:
     - `protocol(schemaId, ...)` for reusable typed data contracts (including `ownerAnswer` flags and `ADR-0018` `redact` paths; in Python, passing a Pydantic `BaseModel` recursively discovers nested `SecretStr` and `SecretBytes` fields automatically).
     - `flowable(kind, ...)` and `createCatalog(...)` to bind plain host functions with explicit trust tiers and typed ports.
     - `defineFlow(id, ...)` to wire nodes and edges deterministically, validate in memory before any side effect, emit canonical JSON via `.toJson()` / `.toCanonicalJson()`, and render zero-side-effect Mermaid diagrams via `flowToMermaid()`.
     - `checkContractDrift(flow, committedJson)` to verify in CI that the code-generated contract matches the committed JSON file.
2. **Non-normative `<name>.runrail.json` filename convention:**
   - `<name>.runrail.json` is the recommended filename pattern for committed workflow contracts so editors and CI tools can attach `spec/v1/flow.schema.json` automatically.
   - Bare `runrail.json` is reserved for optional repository-level tooling configuration.
   - Filenames are strictly non-normative and never enter `documentDigest`.
3. **Zero engine I/O remains unchanged:**
   - The DSL and runtime never read or write files or databases directly; reading/writing `<name>.runrail.json`, `Suspension`, and `TraceRecord` remains the host application's responsibility.

## Consequences

- Developers get typed, refactor-safe contract authoring in TypeScript, Kotlin, and Python while preserving 100% pure JSON IR inspection, living Mermaid diagrams, and cross-language deterministic replay.
- Existing `.flow.json` files remain valid because filenames are non-normative.
