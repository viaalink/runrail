<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0001: Executor Trust Floor, Shape-Bound Standing Grants, Allowlisted Human Channels & Fail-Closed MCP Defaults (RFC A & RFC G)

- **Status:** Accepted - implemented on `main` in `runrail-ts` (`v1.0.0-alpha.2`) and `runrail-kt` (`cbb5ced`); `runrail-py` parity in review (`PR #6`)
- **Date:** 2026-12-02 (decision 2 refined by `ADR-0004`)
- **Continues:** `ADR-0011`, `ADR-0018` (per `GOVERNANCE.md` §2.4)
- **Affects:** `spec/v1/protocols.schema.json`, `spec/v1/flow.schema.json`, `spec/v1/SEMANTICS.md` §2, `spec/v1/conformance/suite.json` (`43a`–`43e`, `45a`, `45b`, `49a`–`49d`), `src/validate.ts`, `src/mcp/index.ts`
- **Digest impact:** None (`documentDigest` unchanged).

## Decision

1. **Authoritative Trust Floor (RFC A):** Effective trust is `max(descriptor.trust ?? "T0", node.trust ?? "T0")` (`T0 < T1 < T2 < T3`). A flow may raise trust above the executor floor (Case `43d`, which requires a human `await` approval or shape-bound standing grant and otherwise fails with `missing_owner_answer`), never lower or omit it away (Cases `43a`–`43c`, `43e`).
2. **Exact Case-Sensitive `humanChannels` Allowlist (RFC G):** Replacing any denylist, an `await` node may feed an `ownerAnswer: true` port ONLY when `awaiting` is omitted, equals `"approval"`, or matches an exact case-sensitive entry in `ValidateOptions.humanChannels` (Cases `45a`, `49a`–`49d`).
3. **Shape-Bound Standing Grants:** `standingGrants` accepts ONLY recursive Merkle `shape(nodeId)` digests (`sha256:...`). Raw `nodeId` or `kind` names are rejected; editing a granted node's config or upstream wiring invalidates the grant (Case `45b`). *Known v1 boundary:* `shape(nodeId)` does not cover runtime values computed by `configExpr`, nor is `shape(nodeId)` cross-flow scoped; hosts granting standing approval to nodes with dynamic `configExpr` should avoid blanket standing grants.
4. **Answer-Channel Host Boundary (`SEMANTICS.md` §2.8):** Hosts MUST bind `resume(answer)` exclusively to an authenticated human channel and MUST NOT expose `resume` / `flow_answer` to the supervised AI.
5. **Fail-Closed MCP Classification & Per-Tool Kinds:** Third-party MCP tools default to `T2` unless `readOnlyHint === true` AND the server is on `policy.trustedReadOnlyServers` (or explicit `allowAutoReadOnly` / `forceTrust`). Production flows enforcing static trust MUST register per-tool kinds (`mcp.<server>.<tool>` via `mcpToolsToDescriptors` + `createMcpToolExecutors`).
