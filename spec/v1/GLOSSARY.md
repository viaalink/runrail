<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# Runrail v1 Plain-Words Glossary (EN / NL)

This is the canonical plain-words glossary for `runrail-spec/v1`. One term per concept; landing pages, hover tooltips, and developer docs derive their definitions from this file.

| Term (EN) | Dutch Term (NL) | Plain Meaning |
|---|---|---|
| **Flow** | **Flow** | A workflow written as a JSON document: steps, and which step feeds which. |
| **Node** | **Stap** | One step in a flow. There are exactly seven node types in v1. |
| **Host node (action)** | **Actiestap** | A step that calls code outside the engine, such as an HTTP check or an MCP tool. |
| **Executor** | **Uitvoerder** | The host code that carries out an action, registered in the host's catalog. |
| **Catalog (registry)** | **Catalogus** | The host's list of allowed actions, with their inputs, outputs, and risk floor. |
| **Param node** | **Invoerstap** | A step that reads an input value provided when the run starts. |
| **Expr node** | **Rekenstap** | A step that calculates a value from other steps' results using a closed set of 37 operators; no arbitrary code runs. |
| **Await node** | **Wachtstap** | A step that pauses the run until a person answers on an allowed human channel. |
| **ForEach node** | **Herhaal-over-lijst** | A step that runs a small inner flow once per item in a list (optionally capped by `limit`). |
| **Repeat node** | **Begrensde lus** | A step that runs a small inner flow again while a condition is true, up to `maxTurns`. |
| **Call node** | **Subflow-aanroep** | A step that invokes another named flow and uses its result (optionally digest-pinned). |
| **Edge** | **Verbinding** | A directed link passing one step's output into a named input port of another step. |
| **Port** | **Poort** | A named input or output on a step. |
| **Target** | **Doelstap** | A step whose result the flow is meant to produce; only steps demanded by a target, output, or deliver contract run. |
| **Ready (condition)** | **Voorwaarde** | A boolean condition on a step; if false, the step is skipped with `Skipped:PredicateFalse`. |
| **After** | **Volgorde-eis** | "Run this step after X", without using X's result or skipping when X skips. |
| **Trust / Risk tier (`T0`–`T3`)** | **Risiconiveau** | How much impact an action can have: `T0` read-only, `T1` low-risk write/policy-checked, `T2` gated action requiring human approval, `T3` critical action requiring human approval and stricter host controls. |
| **Trust / Risk floor** | **Risico-ondergrens** | The catalog's minimum tier for an action (`max(descriptor.trust, node.trust)`); a flow can raise it, never lower it. |
| **Owner answer (`ownerAnswer`)** | **Menselijke goedkeuring** | A port that only an allowed human `await` step may fill. |
| **Channel (`awaiting`)** | **Kanaal** | The host-authenticated route by which a person is asked (default `"approval"` plus `humanChannels`). |
| **Standing grant** | **Vooraf-akkoord** | A pre-recorded permission bound to one exact node digest (`shape(nodeId)`) so it may run without asking each time. |
| **Static validation** | **Vooraf-controle** | Checks run on a flow before anything executes (wiring, schemas, cycles, approval gates). |
| **Plan** | **Uitvoeringsplan** | The deterministic level-by-level order in which the engine runs demanded steps. |
| **Outcome** | **Uitkomst** | What happened to a step: `Produced` (with value and raw digest), `Skipped` (with reason), or `Failed` (with code). |
| **Suspension** | **Pauze-snapshot** | A single-use saved state of a paused run carrying a unique `suspensionId`, minimal needed values, prior settled events, gated actions (`gates`), and an integrity digest (HMAC/verifier + atomic single-use `consumeSuspension` required for gated `T2`/`T3` runs and resumes). |
| **Suspension ID (`suspensionId`)** | **Pauze-ID** | Unique per-suspension identifier (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`) covered by `suspensionDigest`/HMAC and recorded on the resumed `await` `TraceEvent` so one approval can never be replayed twice. |
| **Gates (`Suspension.gates`)** | **Gekoppelde acties** | The engine-computed list inside a suspension showing every risky step the human answer will unlock and its resolved config. |
| **Resume** | **Hervatten** | Continuing a paused run with an authenticated person's `Approval@1` answer. |
| **Document digest (`documentDigest`)** | **Flow-vingerafdruk** | A SHA-256 fingerprint of what the flow does (wiring, expressions, contracts, secret declarations, env defaults); ignores layout and description. |
| **Node shape (`shape(nodeId)`)** | **Stap-vingerafdruk** | A recursive SHA-256 fingerprint of one step and every upstream step feeding it. |
| **Trace** | **Uitvoeringsverslag** | The complete path-ordered record of one run: every step, outcome, approval metadata, step ledger, and hash chain. |
| **Trace chain** | **Hash-keten** | Each event's `eventDigest` hashes the previous event's digest plus the stored event, ending in `traceDigest`. Edit-detecting when unsigned; tamper-evident only when signed or anchored outside the trace. |
| **Signature** | **Handtekening** | Optional host cryptographic signature over `traceDigest` (or `suspensionDigest`). |
| **Redaction & taint** | **Maskering** | Replacing secret values in traces and suspensions with `[REDACTED:Secret]` and marking modified events `tainted: true`. |
| **Replay** | **Offline hercontrole** | Re-running pure decision logic offline from a trace without calling executors, reporting `recomputed`, `consistent`, `unverifiable`, and `mismatched` counts. |
| **Unverifiable** | **Niet hercontroleerbaar** | A step replay cannot re-evaluate because its input was redacted (`tainted`) or erased. |
| **Deliver contract** | **Resultaatcontract** | A rule stating what a successful run must produce; unmet contracts settle the run as `Partial` with structured shortfalls. |
| **Step ledger (`accounting`)** | **Stappenbalans** | Run-level ledger checking `entered == left + dropped` across all top-level planned steps. |
| **Item counts (`findings`)** | **Item-tellingen** | Optional per-hop unit counts reported by executors (`accountedIn`, `accountedOut`, `accountedDropped`) to flag silent item loss. |
| **Lock** | **Slot** | A named mutex (such as a GPU) ensuring only one step uses a scarce resource at a time. |
| **Capability (`needs`)** | **Benodigde capaciteit** | What hardware or service capability a step requires (never a hardcoded hostname). |
| **Placement** | **Plaatsing** | Which device and transport rung actually executed a step. |
| **Subflow** | **Subflow** | A separate named flow invoked by a `call` node. |
| **Pin (`Call.pin`)** | **Vastgepinde versie** | A recorded `documentDigest` on a `call` node so the called subflow cannot change unnoticed. |
| **Conformance suite** | **Conformiteitssuite** | The language-neutral JSON test suite (`spec/v1/conformance/suite.json`) every conformant runtime must pass unmodified. |
| **Host (application)** | **Host-applicatie** | The program embedding the engine (app, server, CLI) that supplies the catalog, auth hooks, and storage. |
| **Host profile** | **Host-profiel** | Planned R2 rules (`HOST-PROFILE.md`) for multi-tenant platforms where customers or AI author flows. |
| **Semantics (node)** | **Betekenis (stap)** | An optional statement on a step of what it means, in IRIs of a standard vocabulary: which duty it fulfils, which kind of document it issues, in which role the person acts. The engine never acts on it; it is signed with the flow. |
| **Semantic projection** | **Semantische projectie** | The same trace read as a W3C PROV document (JSON-LD), recomputed from the trace and never stored in it. |
| **Hint** | **Hint** | Advice from the linter about a place where a flow or trace could say more. A hint never makes a flow invalid. |
