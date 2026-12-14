<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0019: Authenticated Single-Use Suspensions & R1b–R1e Runtime Hardening

- **Status:** Accepted - implemented on `main` in `runrail-ts` (`v1.0.0-alpha.2`) and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-14 (retroactively consolidates shipped `R1b`–`R1e` normative rules)
- **Affects:** `spec/v1/SEMANTICS.md` (§1.1, §2.6, §4, §5, §7), `spec/v1/suspension.schema.json`, `spec/v1/flow.schema.json`, `spec/v1/conformance/suite.json` (`56a`–`63b`, `15c`, `59e`)
- **Digest impact:** Adds `suspensionId`, `atLevel`, and `secretFingerprints` to `Suspension` (`suspensionDigest`); no change to `documentDigest`.

## Context

After `ADR-0001` through `ADR-0007` landed, adversarial testing and cross-language hardening (`R1b` through `R1e`) identified six concrete gaps in pause/resume and runtime enforcement:

1. **Unauthenticated or replayed suspensions:** Without a host secret (or external signature verifier) and atomic single-use consumption, a saved `Suspension` could be edited mid-wait or replayed twice to re-trigger a gated `T2`/`T3` action.
2. **Silent retry amplification on gated actions:** A single human approval covers one execution attempt of a non-idempotent `T2`/`T3` action; automatic retries could double-charge or double-mutate.
3. **Fail-open host configuration:** Starting a gated flow without configuring authentication or a single-use store could execute read-only steps first and only fail later when trying to resume.
4. **Unsafe deserialization and container inputs:** Malformed `Suspension` JSON (null `pins`, dot-prefixed or path-traversal `suspensionId`), weak HMAC secrets (`< 16` bytes), or truthy non-boolean `consumeSuspension` return values (such as a database driver object) could bypass fail-closed checks.
5. **Cross-boundary leaks and lock isolation:** Secrets produced inside a `call` subflow needed to propagate upward to redact the outer caller trace, and identical resource locks across concurrent sibling `forEach` bodies needed to share one run-wide lock pool.
6. **Hardened offline replay and skip-validation defense in depth:** Even under `skipValidation: true`, runtime retry clamping, stale `Call.pin` grant isolation, `forEach` `limit` bounds, non-finite JSONLogic safety, and replay checks for forged downstream hosts or deleted pre-await events needed explicit enforcement.

## Decision

1. **Level-ordered suspension & authenticated `Suspension` (`R1b`, `56a`–`57j`):**
   - Each `Suspension` carries `atLevel`, `suspensionId` matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, unkeyed `suspensionDigest`, and HMAC-SHA256 `signature` (requiring `suspensionSecret >= 16` bytes UTF-8) or host-supplied `verifySuspension`.
   - `verifySuspension`, when supplied alongside `suspensionSecret`, MUST still be evaluated so host-side checks cannot be bypassed.
2. **Atomic single-use consumption & first-run fail-closed check (`R1c`, `60a`–`61f`):**
   - Any flow with an ungranted `T2`/`T3` action at or after an `await` fails before step 1 with `suspension_unauthenticated` (missing key/verifier) or `suspension_consume_required` (missing `consumeSuspension`).
   - `consumeSuspension` runs atomically after all validation/authz checks and before the first resumed node executes. A denial (`{ approved: false }`) consumes the suspension; a refused resume does not. Returning anything other than strict boolean `true` or `false` fails closed with `suspension_consume_failed`.
3. **Static & runtime retry cap on gated actions (`58a`–`58f`, `62a`–`62c`):**
   - Phase 1 rejects `retries > 0` on gated `T2`/`T3` non-idempotent hosts with `retry_on_gated_action`.
   - Under `skipValidation: true`, the runtime still clamps `maxAttempts` to `1` for gated non-idempotent hosts and unregistered hosts.
4. **Catalog trust floor, `Call.pin` isolation, and JSONLogic/replay hardening (`62d`–`63b`, `15c`, `59e`):**
   - `opts.registry` overrides MUST NOT lower a catalog descriptor's trust floor or flip `idempotent` to `true` (`62e`).
   - Under `skipValidation: true`, a stale `Call.pin` does not inherit an enclosing standing grant (`62d`), and `forEach.limit <= 0` processes zero items (`62i`).
   - Non-finite JSONLogic results settle cleanly as `Failed:invalid_expression` without throwing (`62f`); `replayFlow` verifies imbalanced accounting headers, forged hosts downstream of skipped required ports, and missing events before an `Awaiting` stop level (`62g`–`62h`).
   - One run-wide `ResourceLockPool` serializes matching lock names across nested composite bodies (`15c`), and callee secrets propagate upward to redact and taint the caller trace (`59e`).
   - Invalid flow and env name issues carry the machine-readable schema `pattern` (`63a`–`63b`).

## Consequences

- All `R1b`–`R1e` security invariants are backed by 43 dedicated conformance cases in `spec/v1/conformance/suite.json` and pass identically across TypeScript, Kotlin, and Python.
- Older `fnv1a64:` suspensions from pre-v1 embedded engines fail closed with `legacy_digest_invalidation` instead of silently resuming.
