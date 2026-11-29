# Reflow Trademark & Usage Policy

Version: `1.0-draft` · Status: proposal · Maintainer: Kelvin R. Wuite (Viaalink) · Contact: `spec@viaalink.com`

---

## 1. Purpose

The Reflow specification (`reflow-spec/v1`), its JSON schemas, and its conformance suite are open (see [`LICENSE`](./LICENSE) and [`LICENSE-SPEC`](./LICENSE-SPEC)). Anyone may implement, fork, embed, and extend them without permission.

This policy protects only one thing: **the meaning of conformance claims**. It costs nothing to comply; it only requires that a conformance claim be true and backed by verifiable evidence.

---

## 2. Marks

1. **"Reflow"** and **"reflow-spec"** — the project name. May be used freely to refer to the project, the specification, or compatible implementations (e.g., *"an implementation of reflow-spec/v1"*), including by forks and competitors, as long as usage does not imply endorsement or origin.
2. **"Reflow-Spec Conformant"** and the accompanying conformance badge — the *conformance mark*. May be used **only** by an implementation that currently passes the full, unmodified conformance suite for the claimed spec version (see [`CONFORMANCE.md`](./CONFORMANCE.md)).

---

## 3. Rules for the Conformance Mark

An implementation may claim **"Reflow-Spec Conformant v1"** if and only if:
1. It passes **all** cases in `spec/v1/conformance/suite.json` for `reflow-spec/v1`, including all RFC 8785 (JCS) digest vectors and all recursive Merkle `documentDigest` exclusion vectors, unmodified, without skipping.
2. It does not fork, weaken, or selectively run the suite. A modified suite may be used internally, but conformance claims reference the canonical suite as published.
3. The claim names the exact spec version and suite revision (e.g., `reflow-spec/v1 R1`) and is withdrawn within 30 days if a new canonical suite revision is published that the implementation does not yet pass (until re-verified, the implementation must state `"Conformant to reflow-spec/v1 R<n>"`).
4. When a claim is published, the implementer keeps a publicly verifiable record (CI run, test log, or reproducible report) showing the passing run.

---

## 4. Prohibited Uses

* Using the conformance mark (`"Reflow-Spec Conformant"`) without passing the full canonical suite.
* Overstating runtime status in [`CONFORMANCE.md` §3](./CONFORMANCE.md#3-known-gaps-per-runtime-public-always-current).
* Using `"Reflow"` or `"Reflow-Spec"` in a product name in a way that implies the product *is* the standard, or that Viaalink produced or endorses it.
* Claiming conformance to an unpublished spec version (during Stage 0/1 pre-release, no runtime — including Viaalink's own — may display the public conformance mark).

---

## 5. Registration & Enforcement

Viaalink intends to conduct a trademark search and register the distinct conformance mark (`"Reflow-Spec Conformant"`) in the EU/Benelux prior to public v1.0 launch (acknowledging that `"Reflow"` alone is a generic term in web/browser engineering). Until registration is complete, this policy relies on honest usage and the public conformance register ([`CONFORMANCE.md` §4](./CONFORMANCE.md#4-conformance-register)). Misuse will be handled first by a written request, not legal action. Policy updates are announced in the spec changelog.

---

## 6. No License Implication

Nothing in this document limits the rights granted by [`LICENSE`](./LICENSE) (MIT for code and schemas) or [`LICENSE-SPEC`](./LICENSE-SPEC) (CC-BY-4.0 for normative specification prose). Code, schemas, and text may always be used under those licenses, including by non-conformant implementations, without using the conformance mark.
