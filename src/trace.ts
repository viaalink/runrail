// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

import { canonicalJson, sha256Digest } from "./digest.ts";
import type { TraceEvent, TraceRecord } from "./types.ts";

/** Removes `eventDigest` before hashing an event or storing it in `Suspension.priorEvents`. */
export function stripEventDigest(event: TraceEvent): TraceEvent {
  const copy = { ...event };
  delete copy.eventDigest;
  return copy;
}

export function stripEventDigests(events: TraceEvent[]): TraceEvent[] {
  return events.map(stripEventDigest);
}

/**
 * ADR-0006 (RFC J): Exact per-event chain preimage:
 *   "event|" + prevDigest + "|" + JCS(event without eventDigest)
 */
export function computeEventPreimage(prevDigest: string, event: TraceEvent): string {
  return `event|${prevDigest}|${canonicalJson(stripEventDigest(event))}`;
}

/**
 * ADR-0006 (RFC J): Exact trace header preimage:
 *   "trace|" + (lastEventDigest ?? documentDigest) + "|" + JCS(header)
 * where `header` is TraceRecord without { events, traceDigest, signature }.
 */
export function computeTracePreimage(
  lastEventDigest: string,
  trace: Omit<TraceRecord, "events" | "traceDigest" | "signature">,
): string {
  const header: Record<string, unknown> = { ...trace };
  delete header["events"];
  delete header["traceDigest"];
  delete header["signature"];
  return `trace|${lastEventDigest}|${canonicalJson(header)}`;
}

/** Chains an ordered list of stored (redacted) TraceEvents anchored to `documentDigest`. */
export async function chainTraceEvents(documentDigest: string, events: TraceEvent[]): Promise<TraceEvent[]> {
  let prev = documentDigest;
  const out: TraceEvent[] = [];
  for (const ev of events) {
    const clean = stripEventDigest(ev);
    const eventDigest = await sha256Digest(computeEventPreimage(prev, clean));
    prev = eventDigest;
    out.push({ ...clean, eventDigest });
  }
  return out;
}

/** Computes `eventDigest` on every event and `traceDigest` on the final TraceRecord. */
export async function finalizeTrace(traceWithoutDigest: Omit<TraceRecord, "traceDigest">): Promise<TraceRecord> {
  const chainedEvents = await chainTraceEvents(traceWithoutDigest.documentDigest, traceWithoutDigest.events);
  const lastDigest =
    chainedEvents.length > 0
      ? chainedEvents[chainedEvents.length - 1]!.eventDigest!
      : traceWithoutDigest.documentDigest;
  const { events: _events, signature, ...header } = traceWithoutDigest;
  const traceDigest = await sha256Digest(computeTracePreimage(lastDigest, header));
  return {
    ...header,
    events: chainedEvents,
    traceDigest,
    ...(signature ? { signature } : {}),
  };
}

export type VerifyTraceResult =
  | { ok: true }
  | { ok: false; code: "trace_chain_mismatch"; reason: string };

/**
 * ADR-0006 (RFC J): Recomputes every `eventDigest` and `traceDigest` from the stored trace alone.
 * Needs no secrets because the chain covers the stored (redacted) events.
 */
export async function verifyTrace(trace: TraceRecord): Promise<VerifyTraceResult> {
  if (!trace.traceDigest) {
    return { ok: false, code: "trace_chain_mismatch", reason: "TraceRecord is missing traceDigest." };
  }
  let prev = trace.documentDigest;
  for (let i = 0; i < trace.events.length; i++) {
    const ev = trace.events[i]!;
    if (!ev.eventDigest) {
      return {
        ok: false,
        code: "trace_chain_mismatch",
        reason: `TraceEvent[${i}] (${ev.nodeId}) is missing eventDigest.`,
      };
    }
    const expected = await sha256Digest(computeEventPreimage(prev, ev));
    if (ev.eventDigest !== expected) {
      return {
        ok: false,
        code: "trace_chain_mismatch",
        reason: `TraceEvent[${i}] (${ev.nodeId}) eventDigest mismatch (expected ${expected}, got ${ev.eventDigest}).`,
      };
    }
    prev = ev.eventDigest;
  }
  const { events: _events, traceDigest, signature: _signature, ...header } = trace;
  const expectedTraceDigest = await sha256Digest(computeTracePreimage(prev, header));
  if (traceDigest !== expectedTraceDigest) {
    return {
      ok: false,
      code: "trace_chain_mismatch",
      reason: `TraceRecord traceDigest mismatch (expected ${expectedTraceDigest}, got ${traceDigest}).`,
    };
  }
  return { ok: true };
}
