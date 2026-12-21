// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import {
  createCatalog,
  resumeFlow,
  runFlow,
  type FlowDefinition,
  type JsonValue,
  type RunResult,
} from "../../src/index.ts";

/**
 * Deterministic host for examples/06-publication-consent.runrail.json. Every input
 * that could vary between runs (suspension id, subject, policy decision, request)
 * is fixed here, so the stored trace and projection can be compared byte for byte.
 */
const ODRL = "http://www.w3.org/ns/odrl/2/";

export const CONSENT_REQUEST: JsonValue = {
  asset: "https://example.org/photos/2026/team-day-014.jpg",
  requester: "https://example.org/people/editor",
  purpose: "Publication on the public website",
};

export const CONSENT_SUBJECT = { type: "user", id: "https://example.org/people/pictured-person" };

export const CONSENT_CATALOG = createCatalog({
  "consent.record": {
    descriptor: {
      kind: "consent.record",
      trust: "T2",
      inputs: [
        { name: "request", schemaId: "PublicationRequest@1" },
        { name: "approval", schemaId: "Approval@1", ownerAnswer: true },
      ],
      output: { name: "out", schemaId: "OdrlAgreement@1" },
    },
    execute: ({ inputs }) => {
      const request = inputs['request'] as { asset: string; requester: string };
      return {
        "@context": "http://www.w3.org/ns/odrl.jsonld",
        "@type": "Agreement",
        uid: "https://example.org/policies/consent/team-day-014",
        permission: [
          {
            target: request.asset,
            assigner: CONSENT_SUBJECT.id,
            assignee: request.requester,
            action: `${ODRL}display`,
          },
        ],
      };
    },
  },
  "notify.send": {
    descriptor: {
      kind: "notify.send",
      trust: "T2",
      inputs: [
        { name: "agreement", schemaId: "OdrlAgreement@1" },
        { name: "approval", schemaId: "Approval@1", ownerAnswer: true },
      ],
      output: { name: "out", schemaId: "Notice@1" },
    },
    execute: ({ inputs }) => ({
      informed: (inputs['agreement'] as { permission: Array<{ assignee: string }> }).permission[0]!.assignee,
      about: (inputs['agreement'] as { uid: string }).uid,
    }),
  },
});

export async function runConsentExample(flow: FlowDefinition): Promise<RunResult> {
  const used = new Set<string>();
  const opts = {
    catalog: CONSENT_CATALOG,
    params: { request: CONSENT_REQUEST },
    suspensionSecret: "example-only-suspension-key",
    newSuspensionId: () => "consent-example-0001",
    consumeSuspension: ({ suspensionId }: { suspensionId: string }) =>
      used.has(suspensionId) ? false : (used.add(suspensionId), true),
  };
  const first = await runFlow(flow, opts);
  if (first.status !== "Suspended") return first;
  return resumeFlow(flow, first.suspension, { approved: true }, {
    ...opts,
    subject: CONSENT_SUBJECT,
    authorizeResume: () => ({ decision: true, policyVersion: "consent-policy-2026-12", decisionId: "decision-0001" }),
  });
}
