<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0006: Hash-Chained Trace, Redaction Taint & Replay Verification Levels (RFC J)

- **Status:** Accepted - implemented on `main` in `runrail-ts` (`v1.0.0-alpha.2`) and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-02
- **Affects:** `spec/v1/trace.schema.json`, `spec/v1/SEMANTICS.md` §5 (+ §7), `spec/v1/CANONICALIZATION.md` (§3), `spec/v1/conformance/suite.json` (`52a`–`52f`), `src/trace.ts`, `src/replay.ts`
- **Digest impact:** None on `documentDigest`. Adds new trace-level digests.

## Context

1. **The trace is hashed per output, not as a whole.** `TraceEvent.outcome.digest` covers one value and `outputsDigest` covers the final outputs. Nothing binds the events to each other, so an event can be removed, reordered or edited (for example a `Skipped` reason) without any digest changing. Public copy says "Merkle Trace" and "tamper-evident"; the artifact does not support that yet.
2. **Replay after redaction is undefined.** `outcome.digest` hashes the raw value (SEMANTICS §5.3) while the stored value is `[REDACTED:Secret]`. Re-evaluating an `expr` downstream of a secret cannot reproduce the recorded digest. Case `16` contains no secrets, so this is untested.

## Decision

### 1. Redaction taint

- `TraceEvent.tainted: true` MUST be set when redaction changed that event's `outcome.value` or `outcome.message`. It is omitted otherwise.
- `outcome.digest` keeps its meaning: the digest of the **raw** value.

### 2. Event chain and trace digest

Computed when a `TraceRecord` is emitted, over the **stored (redacted)** form, in final path order:

```
eventDigest[0] = sha256("event|" + documentDigest      + "|" + JCS(event[0] without eventDigest))
eventDigest[i] = sha256("event|" + eventDigest[i - 1]  + "|" + JCS(event[i] without eventDigest))

header      = TraceRecord without { events, traceDigest, signature }
traceDigest = sha256("trace|" + (eventDigest[last] ?? documentDigest) + "|" + JCS(header))
```

- `eventDigest` is stored on each `TraceEvent`; `traceDigest` on the `TraceRecord`.
- Optional `TraceRecord.signature: { alg, keyId, value }` is a host-supplied signature over the `traceDigest` string. The engine never holds keys and never signs.
- `verifyTrace(trace)` recomputes the chain from the file alone. It needs no secrets, because the chain covers the redacted form.

### 3. What this does and does not prove (normative wording for docs)

- **Unsigned:** detects removal, reordering or editing of events by anyone who does not also recompute every later digest. It does **not** stop a party who can rewrite the whole file.
- **Signed or externally anchored** (signature, or `traceDigest` stored in a separate system at run end): tamper-evident against anyone without the key or the anchor.
- Documentation MUST NOT say "tamper-evident" or "Merkle trace" without naming which of the two applies.

### 4. Replay verification levels

`replayFlow()` classifies every event:

| Class | Condition | Replay behaviour |
|---|---|---|
| **verified** | Untainted, and no tainted event upstream | Host outputs are taken from the trace and checked against `outcome.digest`; pure nodes (`expr`, `ready`, `whileTrue`, `deliver`) are re-evaluated and their digest compared. |
| **unverifiable** | Tainted, **or** any transitive upstream event is tainted | The recorded outcome is accepted as given and counted. Not re-evaluated, because the inputs are not available. |
| **mismatch** | A verified-class event whose recomputed digest or outcome kind differs | Replay fails. |

- The replay result reports `{ verified, unverifiable, mismatched }` counts and the list of unverifiable node ids.
- `digestMatch` is `true` only when `mismatched === 0`.
- `outputsDigest` is compared only when no output node is unverifiable; otherwise it is reported as `outputsDigest: "unverifiable"`.
- Replay always runs `verifyTrace()` first; a broken chain fails replay with `trace_chain_mismatch`.

### 5. Suspension

`Suspension.priorEvents` are carried without `eventDigest`. The chain is computed over the final event list when the resumed run emits its `TraceRecord`, because the `await` event changes from `Skipped:Awaiting` to `Produced` on resume.

## Required conformance cases (to be written)

- `52a` chain vector with all intermediates (`eventPreimage[i]`, `eventDigest[i]`, `traceDigest`), verifiable with `printf | sha256sum`.
- `52b` removing one event ⇒ `trace_chain_mismatch`.
- `52c` editing a skip reason ⇒ `trace_chain_mismatch`.
- `52d` secret flows through `expr`: event `tainted: true`; replay reports it unverifiable; `digestMatch: true`.
- `52e` taint closure: a node downstream of a tainted node whose own value contains no secret substring is still unverifiable.
- `52f` chain over a resumed run equals the chain over the same events from an uninterrupted run with the same answer.

## Consequences

- Traces grow by one digest per event.
- "Replay verified" becomes a three-way statement. This is weaker wording than today's "byte-identical replay", and it is accurate.
- Kotlin must implement the same chain; the fnv1a64 engine cannot.
