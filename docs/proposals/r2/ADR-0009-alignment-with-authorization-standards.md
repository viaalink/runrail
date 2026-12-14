<!--
SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink

SPDX-License-Identifier: CC-BY-4.0
-->

# ADR-0009: Alignment With External Authorization Standards (AuthZEN, MCP Enterprise-Managed Authorization)

- **Status:** Partially implemented (OpenID AuthZEN hooks & `@viaalink/runrail/authz` shipped in `ADR-0007`; MCP enterprise-managed authorization remains Proposed for R2)
- **Date:** 2026-12-02
- **Layer:** Host profile + adapters (no core dependency)
- **Affects:** `spec/v1/SEMANTICS.md` §2.8, new subpath `@viaalink/runrail/authz`, `@viaalink/runrail/mcp`, `docs/DEVELOPER-GUIDE.md`, landing copy
- **Digest impact:** None.
- **Depends on:** the authorization hooks (`authorizeResume`, `authorizeCall`), now implemented in `ADR-0007`.

## Context

Runrail decides **whether a workflow is safely wired**. It deliberately does not decide **who a caller is** or **whether that caller may act**. Two open standards now cover that second question, and customers will ask how Runrail relates to them.

- **OpenID AuthZEN Authorization API 1.0** was approved as a Final Specification in January 2026. It standardises the call between an enforcement point and a decision point, with an information model of Subject, Action, Resource, Context and Decision. A Dutch government profile (Logius, "NLgov Profile for OpenID AuthZEN") exists as a proposed version.
- **MCP Enterprise-Managed Authorization** (`io.modelcontextprotocol/enterprise-managed-authorization`) became stable in June 2026. It lets an organisation's identity provider decide which MCP servers a client may reach. Both client and server must support it.

Human approval of tool calls is also a standard feature of the main agent SDKs. Those check at runtime, per call.

## Decision

### 1. Runrail is an enforcement point, never a decision point

The engine calls a host-supplied function and records the answer. It contains no policy language, no identity logic and no network client.

### 2. AuthZEN is the reference shape for decision requests

| Runrail | AuthZEN field |
|---|---|
| Authenticated person or service resuming / running | `subject { type, id }` |
| `"runrail.resume"`, `"runrail.call"`, `"runrail.release"` (ADR-0010) | `action.name` |
| The node: `resource.type = "runrail.node"`, `resource.id = nodeId` | `resource` |
| `flowId`, `documentDigest`, `kind`, `shape`, `effectiveTrust`, `tenantId` | `resource.properties` |
| `channel`, gated actions, budget state | `context` |
| allow / deny, plus `policyVersion`, `decisionId` | `decision` + response `context` |

- `@viaalink/runrail/authz/authzen` ships an adapter that turns a hook call into an AuthZEN Access Evaluation request against a configured decision point. It is a separate subpath with its own dependency on `fetch` only.
- Other adapters (Cedar, OPA, Cerbos, a NATS capability-token check) implement the same hook interface.
- **Fail closed:** an adapter error or timeout is a deny (`resume_not_authorized` / `policy_denied`).
- Replay never calls a decision point; it reads the recorded decision.

### 3. MCP Enterprise-Managed Authorization governs reach, not risk

- The Runrail MCP bridge is an MCP client. Tokens are obtained by the host; the bridge never stores credentials in a flow.
- When the host uses EMA, the catalogue (ADR-0008) for a tenant or user MUST list only tools on servers that identity provider has authorised. An unreachable tool is absent from the catalogue, so a flow using it fails with `unknown_kind`.
- EMA does not change trust classification. A tool on an authorised server is still `T2` by default under the fail-closed rule of ADR-0001. "The IdP allows this server" and "this tool needs a human" are separate questions.

### 4. How Runrail's approval differs from SDK approval (normative wording for docs)

> Agent SDKs ask for approval when a gated tool is called. Runrail refuses to load a workflow in which a gated tool could be reached without a human answer, and then also enforces the answer at run time.

Documentation SHOULD present the two as complementary. A host can use an agent SDK for conversation and Runrail for any multi-step action that changes something.

### 5. Out of scope

Identity proofing, session management, token formats, consent screens and policy authoring are the host's and the identity provider's job.

## Conformance

No cases in the core suite. A **host-profile** test set (see ADR-0010, ADR-0014) checks: adapter error ⇒ deny; decision fields recorded on the trace; replay passes with no decision point configured.

## Consequences

- Buyers get a familiar answer to "who may call what" without Runrail growing an auth system.
- The Dutch public and care sector has an AuthZEN profile to point to; check its status before citing it to a customer.
- Two external specs become things to track. Both are young: verify against the primary texts before each release.

## Sources

- OpenID Authorization API 1.0 (Final): https://openid.net/specs/authorization-api-1_0-final.html
- AuthZEN WG specifications: https://openid.net/wg/authzen/specifications/
- NLgov AuthZEN profile: https://gitdocumentatie.logius.nl/publicatie/api/authzen/1.0.0/
- MCP Enterprise-Managed Authorization: https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization
- MCP blog, EMA stable: https://blog.modelcontextprotocol.io/posts/enterprise-managed-auth/
