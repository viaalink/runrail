// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

package runrail

import "fmt"

// StripEventDigest returns a shallow copy of a TraceEvent map without "eventDigest".
func StripEventDigest(ev map[string]any) map[string]any {
	cp := make(map[string]any, len(ev))
	for k, v := range ev {
		if k == "eventDigest" {
			continue
		}
		cp[k] = v
	}
	return cp
}

// StripEventDigests returns a new slice of trace events with "eventDigest" removed from each element.
func StripEventDigests(events []any) []any {
	out := make([]any, len(events))
	for i, e := range events {
		if em, ok := e.(map[string]any); ok {
			out[i] = StripEventDigest(em)
		} else {
			out[i] = e
		}
	}
	return out
}

// ComputeEventPreimage builds ADR-0006 (RFC J) per-event chain preimage:
//
//	"event|" + prevDigest + "|" + JCS(event without eventDigest)
func ComputeEventPreimage(prevDigest string, ev map[string]any) (string, error) {
	c, err := CanonicalJSON(StripEventDigest(ev))
	if err != nil {
		return "", err
	}
	return "event|" + prevDigest + "|" + c, nil
}

// ComputeTracePreimage builds ADR-0006 (RFC J) trace header preimage:
//
//	"trace|" + lastEventDigest + "|" + JCS(header without events, traceDigest, signature)
func ComputeTracePreimage(lastEventDigest string, trace map[string]any) (string, error) {
	header := make(map[string]any, len(trace))
	for k, v := range trace {
		if k == "events" || k == "traceDigest" || k == "signature" {
			continue
		}
		header[k] = v
	}
	c, err := CanonicalJSON(header)
	if err != nil {
		return "", err
	}
	return "trace|" + lastEventDigest + "|" + c, nil
}

// ChainTraceEvents chains an ordered list of stored (redacted) trace events anchored to documentDigest.
func ChainTraceEvents(documentDigest string, events []map[string]any) ([]map[string]any, error) {
	prev := documentDigest
	out := make([]map[string]any, len(events))
	for i, ev := range events {
		clean := StripEventDigest(ev)
		pre, err := ComputeEventPreimage(prev, clean)
		if err != nil {
			return nil, err
		}
		dig := SHA256String(pre)
		prev = dig
		clean["eventDigest"] = dig
		out[i] = clean
	}
	return out, nil
}

// FinalizeTrace computes eventDigest on every event and traceDigest on the TraceRecord map.
func FinalizeTrace(trace map[string]any) (map[string]any, error) {
	docDigest := asString(trace["documentDigest"])
	rawEvents := asSlice(trace["events"])
	events := make([]map[string]any, len(rawEvents))
	for i, re := range rawEvents {
		events[i] = asMap(re)
	}
	chained, err := ChainTraceEvents(docDigest, events)
	if err != nil {
		return nil, err
	}
	lastDigest := docDigest
	if len(chained) > 0 {
		lastDigest = asString(chained[len(chained)-1]["eventDigest"])
	}
	pre, err := ComputeTracePreimage(lastDigest, trace)
	if err != nil {
		return nil, err
	}
	traceDigest := SHA256String(pre)

	out := make(map[string]any, len(trace)+1)
	for k, v := range trace {
		out[k] = v
	}
	evAny := make([]any, len(chained))
	for i, e := range chained {
		evAny[i] = e
	}
	out["events"] = evAny
	out["traceDigest"] = traceDigest
	return out, nil
}

// VerifyTraceResult reports whether a stored TraceRecord's hash chain is intact.
type VerifyTraceResult struct {
	OK     bool
	Code   string
	Reason string
}

// VerifyTrace recomputes every eventDigest and traceDigest from the stored trace alone.
func VerifyTrace(trace map[string]any) VerifyTraceResult {
	traceDigest := asString(trace["traceDigest"])
	if traceDigest == "" {
		return VerifyTraceResult{OK: false, Code: "trace_chain_mismatch", Reason: "TraceRecord is missing traceDigest."}
	}
	prev := asString(trace["documentDigest"])
	rawEvents := asSlice(trace["events"])
	for i, re := range rawEvents {
		ev := asMap(re)
		gotDig := asString(ev["eventDigest"])
		if gotDig == "" {
			return VerifyTraceResult{
				OK:     false,
				Code:   "trace_chain_mismatch",
				Reason: fmt.Sprintf("TraceEvent[%d] (%s) is missing eventDigest.", i, asString(ev["nodeId"])),
			}
		}
		pre, err := ComputeEventPreimage(prev, ev)
		if err != nil {
			return VerifyTraceResult{OK: false, Code: "trace_chain_mismatch", Reason: err.Error()}
		}
		expected := SHA256String(pre)
		if gotDig != expected {
			return VerifyTraceResult{
				OK:     false,
				Code:   "trace_chain_mismatch",
				Reason: fmt.Sprintf("TraceEvent[%d] (%s) eventDigest mismatch (expected %s, got %s).", i, asString(ev["nodeId"]), expected, gotDig),
			}
		}
		prev = gotDig
	}
	pre, err := ComputeTracePreimage(prev, trace)
	if err != nil {
		return VerifyTraceResult{OK: false, Code: "trace_chain_mismatch", Reason: err.Error()}
	}
	expectedTrace := SHA256String(pre)
	if traceDigest != expectedTrace {
		return VerifyTraceResult{
			OK:     false,
			Code:   "trace_chain_mismatch",
			Reason: fmt.Sprintf("TraceRecord traceDigest mismatch (expected %s, got %s).", expectedTrace, traceDigest),
		}
	}
	return VerifyTraceResult{OK: true}
}
