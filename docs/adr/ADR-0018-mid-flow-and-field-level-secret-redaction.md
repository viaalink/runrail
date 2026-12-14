<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0018: Mid-Flow & Field-Level Secret Redaction via Data Contracts

- **Status:** Accepted - implemented on `main` in `runrail-ts` and `runrail-kt` (`cbb5ced`); `runrail-py` parity (with automatic Pydantic `SecretStr` / `SecretBytes` discovery) in review (`PR #6`)
- **Date:** 2026-12-14
- **Affects:** `spec/v1/protocols.schema.json` (optional `PortSpec.redact`), `spec/v1/SEMANTICS.md` (§5), `spec/v1/conformance/suite.json` (new `secretRedactionVectors` `67a` to `67f`), `CONFORMANCE.md`, `spec/v1/KOTLIN-COMPATIBILITY.md`, `src/types.ts`, `src/engine.ts`, `src/protocol.ts`, `src/builder.ts`, `test/secret-redaction.test.ts`
- **Digest impact:** None for any existing flow. `PortSpec.redact` lives on `ExecutorDescriptor` in the catalog/registry rather than `FlowDefinition`, so all 150 conformance cases and all 171 recorded document digests remain byte-identical.

## Context

1. **`ADR-0003` only collects secrets at flow entry (`env` with `type: "Secret"` and `param` with `schemaId: "Secret@1"`).** That leaves two common real-world cases unprotected unless the host writes bespoke scrubbing glue:
   - **Mid-flow secrets:** a step fetches or mints a credential during execution (for example an OAuth bearer token from `oauth.token`, a secret read from `via vault` or HashiCorp Vault, or a one-time secret entered via a human `await` with `schemaId: "Secret@1"`).
   - **Field-level secrets and PII inside structured data contracts:** a step produces or consumes an object such as `{ accessToken, expiresIn }` or `{ name, email }` where only specific fields must never appear in traces or suspensions (matching Python Pydantic `SecretStr` fields and TypeScript `protocol()` data contracts).
2. **Data contracts already know which fields are sensitive.** In Python (`Pydantic` `SecretStr` fields on a `Protocol` model) and TypeScript (`protocol("VaultToken@1").type<...>().redact("accessToken")` or `Secret`), declaring sensitivity once on the data contract eliminates ad-hoc redaction logic across flowables.
3. **Freezing this before public `v1.0`** ensures TypeScript, Kotlin, Python, and Go implement identical mid-flow and field-level redaction rules from day one.

## Decision

### 1. `PortSpec.redact` in `protocols.schema.json`

`PortSpec` accepts an optional `redact` field: an array of unique dot-separated field paths matching `^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z_][A-Za-z0-9_-]*)*$` (max 128 characters per path).

```json
{
  "name": "out",
  "schemaId": "VaultToken@1",
  "redact": ["accessToken", "nested.refreshToken"]
}
```

### 2. Normative Mid-Flow & Field-Level Collection Rules (`SEMANTICS.md` §5)

Every conformant runtime maintains a run-wide `secretValues` set shared across nested `forEach` bodies, `repeat` bodies, and `call` subflows (`ADR-0003` / `R1e`):

1. **Whole-port `Secret@1` outputs and answers:**
   - When a `host` node settles as `Produced(value, digest)` and `descriptor.output.schemaId === "Secret@1"`, every non-empty string leaf in `value` (a string, or strings inside arrays/objects) MUST be added to `secretValues`.
   - When a resumed `await` node has `schemaId === "Secret@1"`, every non-empty string leaf in the bound answer MUST be added to `secretValues`.
2. **Field-level `PortSpec.redact` on host outputs and inputs:**
   - When a `host` node settles as `Produced(value, digest)` and `descriptor.output.redact` is non-empty, for every dot-path in `descriptor.output.redact` the runtime MUST walk `value` (traversing arrays transparently at any level) and add every non-empty string leaf found at that path to `secretValues`.
   - When a `host` node binds an input port `p` with non-empty `p.redact`, the runtime MUST walk `bound[p.name]` using the same path rule and add every non-empty string leaf found to `secretValues`. This ensures sensitive fields arriving from a `param` or `expr` node are also scrubbed before trace or suspension emission.
3. **Strings only (no scalar substring corruption):** Non-string scalars (numbers, booleans, `null`) at a `redact` path MUST NOT be added to `secretValues` to avoid corrupting unrelated JSON text via substring replacement.
4. **Uniform redaction, taint, and replay:**
   - All collected values are redacted with the exact `ADR-0003` / `ADR-0006` pipeline (`"[REDACTED:Secret]"`, longest-first substring replacement across `TraceEvent.outcome.value`, `TraceEvent.outcome.message`, `RunResult.Failed.message`, `Suspension.pins`, `Suspension.context`, `Suspension.gates`, and `Suspension.priorEvents`).
   - Any `TraceEvent` modified by redaction carries `tainted: true`, while `outcome.digest` remains the SHA-256 digest of the raw pre-redaction value. `replayFlow()` skips value re-hashing on `tainted: true` events while still verifying the `eventDigest` -> `traceDigest` chain.
   - Because `secretValues` is shared across `forEach`, `repeat`, and `call`, secrets collected inside a body or callee propagate upward to redact outer caller traces and suspensions (matching Case `59e`).
5. **Suspension behavior (fail-closed):**
   - Mid-flow secrets produced before an `await` are scrubbed from `Suspension.pins` and `Suspension.context` so they are never persisted on disk. Because mid-flow secrets are not `env` inputs, they cannot be re-hydrated automatically on `resume()`; workflows that need a short-lived credential after human approval should either pass a long-lived key via `env` (`type: "Secret"`) or fetch the short-lived token in a step after the `await` gate.

### 3. TypeScript & Python Ergonomics (Non-Normative)

- **TypeScript (`@viaalink/runrail`):** Exports a built-in `Secret` protocol (`protocol("Secret@1").type<string>()`), supports `protocol("VaultToken@1", { redact: ["accessToken"] })` and `.redact("accessToken")` with compile-time key checking, and accepts `.env("apiKey", Secret, { required: true })` in `defineFlow()` (forbidding `default` on secrets at compile time).
- **Python (`runrail-py`):** Pydantic `SecretStr` fields on `Env` models map to `env[].type = "Secret"`, and `SecretStr` fields on `Protocol` dataclasses/models map automatically to `PortSpec.redact` paths.

## Verification

- Six conformance vectors (`67a` to `67f`) under `suite.json#secretRedactionVectors`, verified by `test/secret-redaction.test.ts`:
  - `67a`: host outputting `Secret@1` redacts producer, downstream derived strings, and suspension pins/context.
  - `67b`: host outputting `VaultToken@1` with `redact: ["accessToken"]` redacts `accessToken` and downstream error messages while leaving `expiresIn` readable.
  - `67c`: nested object + array paths (`person.email`, `contacts.email`) redact nested PII while preserving sibling fields.
  - `67d`: mid-flow secret produced inside a called subflow propagates upward to redact the outer caller trace.
  - `67e`: input-port `redact: ["email"]` scrubs sensitive fields arriving from a `param` node.
  - `67f`: offline `replayFlow()` verifies hash-chained traces with tainted mid-flow secrets (`digestMatch: true`, `mismatched: 0`).
