// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import type { AuthorizerHook, AuthzDecision, AuthzRequest } from "../types.ts";

export interface AuthzenHttpOptions {
  /** Base URL of an OpenID AuthZEN 1.0 PDP (e.g., Cerbos, OPA/Cedar gateway, or Viaalink PDP). */
  endpoint: string;
  /** Optional static headers (e.g., Authorization bearer token) forwarded to the PDP. */
  headers?: Record<string, string>;
  /** Optional fetch implementation override for custom runtimes or unit tests. */
  fetchImpl?: typeof fetch;
}

/**
 * ADR-0007 (RFC K): Zero-dependency OpenID AuthZEN 1.0 HTTP adapter for `authorizeResume` / `authorizeCall`.
 * Sends `{ subject, action, resource, context }` to `POST <endpoint>/access/v1/evaluation`
 * and fails closed (`decision: false`) on any non-2xx or malformed response.
 */
export function createAuthzenAuthorizer(options: AuthzenHttpOptions): AuthorizerHook {
  const fetchFn = options.fetchImpl ?? fetch;
  const url = `${options.endpoint.replace(/\/$/, "")}/access/v1/evaluation`;

  return async (req: AuthzRequest): Promise<AuthzDecision> => {
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(options.headers ?? {}),
        },
        body: JSON.stringify(req),
      });
      if (!res.ok) return { decision: false };
      const body = (await res.json()) as Record<string, unknown>;
      const ctx = (body["context"] && typeof body["context"] === "object" ? body["context"] : {}) as Record<string, unknown>;
      return {
        decision: body["decision"] === true,
        ...(typeof ctx["channel"] === "string" ? { channel: ctx["channel"] } : {}),
        ...(typeof ctx["policyVersion"] === "string"
          ? { policyVersion: ctx["policyVersion"] }
          : typeof body["policyVersion"] === "string"
            ? { policyVersion: body["policyVersion"] }
            : {}),
        ...(typeof ctx["decisionId"] === "string"
          ? { decisionId: ctx["decisionId"] }
          : typeof body["decisionId"] === "string"
            ? { decisionId: body["decisionId"] }
            : {}),
      };
    } catch {
      return { decision: false };
    }
  };
}
