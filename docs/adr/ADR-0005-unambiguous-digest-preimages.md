<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0005: Unambiguous `documentDigest` Preimages (RFC I)

- **Status:** Accepted - implemented on `main` in `runrail-ts` (`v1.0.0-alpha.2`) and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-02
- **Affects:** `spec/v1/CANONICALIZATION.md` §2, `spec/v1/flow.schema.json`, `spec/v1/protocols.schema.json`, `spec/v1/SEMANTICS.md` §2.6, `spec/v1/conformance/suite.json` (`51a`–`51e`), `src/validate.ts`, `src/digest.ts`
- **Digest impact:** **Yes, narrow.** Only flows that declare `deliver[].because` get a new `documentDigest`. All other flows keep byte-identical digests (cases `44d`, `51c` and the `documentDigestExclusionVector` must stay green unchanged).

## Context

`Shapes.document` builds its preimage by joining strings with `|`, `,`, `=`, `:` and `<-`. Several interpolated fields are unconstrained free text, so two different documents can produce the same preimage and therefore the same digest:

| Field | Interpolated into | Example collision |
|---|---|---|
| `env[].name` | `\|env:` and `\|secrets:` | One required param named `A\|secrets:TOKEN` hashes like required `A` plus Secret `TOKEN`; `["A,B"]` hashes like `["A","B"]`. This reopens the Secret-downgrade gap closed by ADR-0002. |
| `deliver[].because` | `\|deliver:` | Free text containing `,node=sha256:…::` can imitate a second deliver entry or a following suffix. |
| `outputs` keys | `\|outputs:` | A key containing `=` or `,` can imitate another output binding. |
| `edges[].toPort` | per-node `up` | A port name containing `,` or `<-` can imitate another feeder. |
| `Call.flow` | `callsPart` | A flow name containing `=` or `,` can imitate another callee entry. |

`def.id` and node ids are already pattern-restricted and safe. `JCS(expect)` is self-delimiting.

## Decision

1. **One identifier pattern for everything that is interpolated raw.**
   `Name = ^[A-Za-z_][A-Za-z0-9_.-]{0,63}$` applies to `ParamSpec.name`, `ParamNode.name`, `EdgeDef.toPort`, `PortSpec.name` and the keys of `FlowDefinition.outputs`.
   `Call.flow` uses the existing `FlowDefinition.id` pattern `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$`.
2. **Phase 1 enforces the patterns itself**, independent of JSON Schema validation, with new structural codes emitted in precedence group 1:
   `invalid_env_name`, `invalid_port_name`, `invalid_output_name`, `invalid_flow_name`.
3. **`because` is encoded, not restricted.** The `|deliver:` entry becomes
   `${node}=${shape(node)}:${expect !== undefined ? JCS(expect) : ""}:${because !== undefined ? JCS(because) : ""}`.
   `JCS(because)` is a quoted, escaped JSON string, so an absent `because` (empty) and an empty-string `because` (`""`) are distinguishable and no character inside it can terminate the entry.
4. **Rule for future fields.** Any value interpolated into a digest preimage MUST either match a delimiter-free pattern or be JCS-encoded. New suffixes MUST state which.

## Consequences

- Flows with names outside the pattern (spaces, `$`, `:`) become invalid. None of the 58 suite fixtures or the two Android production fixtures use such names; check private playbooks before merging.
- `Call.pin` values for callees that declare `because` must be regenerated.
- This is the last planned digest-affecting change before the public freeze; ADR-0004, ADR-0006 and ADR-0007 do not touch `documentDigest`.
