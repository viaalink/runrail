// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

package runrail

import (
	"fmt"
	"math"
)

// ReplayFlow verifies a stored TraceRecord offline without invoking live host
// executors or authorization hooks (ADR-0006 RFC J & ADR-0007 RFC K).
func ReplayFlow(flow map[string]any, recordedTrace map[string]any, opts RunOptions) (ReplayResult, error) {
	failReplay := func(code, msg string) ReplayResult {
		return ReplayResult{
			Result:              RunResult{Status: "Failed", Code: code, Message: msg},
			DigestMatch:         false,
			NoMismatch:          false,
			UnverifiableNodeIDs: []string{},
			OutputsDigest:       "mismatch",
			Mismatches:          []ReplayMismatch{},
		}
	}

	chainCheck := VerifyTrace(recordedTrace)
	if !chainCheck.OK {
		return failReplay("trace_chain_mismatch", chainCheck.Reason), nil
	}

	val, err := ValidateAndPlan(flow, ValidateOptions{
		Registry:       opts.Registry,
		Subflows:       opts.Subflows,
		Env:            opts.Env,
		StandingGrants: opts.StandingGrants,
		HumanChannels:  opts.HumanChannels,
		SkipEnvCheck:   true,
	})
	if err != nil {
		return ReplayResult{}, err
	}
	if val.Plan == nil {
		code := "validation_failed"
		if len(val.Issues) > 0 {
			code = val.Issues[0].Code
		}
		return failReplay(code, "Validation failed during replay."), nil
	}
	plan := val.Plan
	if plan.DocumentDigest != asString(recordedTrace["documentDigest"]) {
		return failReplay("document_digest_mismatch",
			fmt.Sprintf("Trace documentDigest '%s' does not match flow '%s'.", asString(recordedTrace["documentDigest"]), plan.DocumentDigest)), nil
	}

	nodeShapes, err := ComputeNodeShapes(flow)
	if err != nil {
		return ReplayResult{}, err
	}
	grants := make(map[string]bool, len(opts.StandingGrants))
	for _, g := range opts.StandingGrants {
		grants[g] = true
	}

	topRecorded := make(map[string]map[string]any)
	for _, re := range asSlice(recordedTrace["events"]) {
		em := asMap(re)
		if len(asSlice(em["path"])) == 1 {
			topRecorded[asString(em["nodeId"])] = em
		}
	}

	outgoing := make(map[string][]string)
	incoming := make(map[string][]map[string]any)
	for _, re := range asSlice(flow["edges"]) {
		e := asMap(re)
		from := asString(e["from"])
		to := asString(e["to"])
		outgoing[from] = append(outgoing[from], to)
		incoming[to] = append(incoming[to], e)
	}

	// Propagate redaction taint downstream.
	unverifiableSet := make(map[string]bool)
	var taintQ []string
	for nid, ev := range topRecorded {
		if t, _ := ev["tainted"].(bool); t {
			unverifiableSet[nid] = true
			taintQ = append(taintQ, nid)
		}
	}
	for len(taintQ) > 0 {
		cur := taintQ[0]
		taintQ = taintQ[1:]
		for _, nxt := range outgoing[cur] {
			if !unverifiableSet[nxt] {
				unverifiableSet[nxt] = true
				taintQ = append(taintQ, nxt)
			}
		}
	}

	byID := make(map[string]map[string]any)
	for _, rn := range asSlice(flow["nodes"]) {
		n := asMap(rn)
		byID[asString(n["id"])] = n
	}

	values := make(map[string]any)
	outcomes := make(map[string]map[string]any)
	mismatches := []ReplayMismatch{}
	unverifiableIDs := []string{}
	recomputed := 0
	consistent := 0
	unverifiable := 0

	if accOK, accReason := VerifyAccounting(recordedTrace); !accOK {
		mismatches = append(mismatches, ReplayMismatch{
			NodeID:   "$accounting",
			Expected: "balanced",
			Actual:   accReason,
		})
	}

	levelByNode := make(map[string]int)
	for lIdx, lvl := range plan.Levels {
		for _, nid := range lvl {
			levelByNode[nid] = lIdx
		}
	}
	earliestStop := math.MaxInt
	for _, re := range asSlice(recordedTrace["events"]) {
		em := asMap(re)
		if len(asSlice(em["path"])) != 1 {
			continue
		}
		om := asMap(em["outcome"])
		nid := asString(em["nodeId"])
		onErr := asString(byID[nid]["onError"])
		if onErr == "" {
			onErr = "Fail"
		}
		isStop := (asString(om["kind"]) == "Skipped" && asString(om["reason"]) == "Awaiting") ||
			(asString(om["kind"]) == "Failed" && onErr == "Fail")
		if isStop {
			if lvl, ok := levelByNode[nid]; ok && lvl < earliestStop {
				earliestStop = lvl
			}
		}
	}

	for _, nid := range plan.OrderedNodeIDs {
		node := byID[nid]
		if node == nil {
			continue
		}
		recEv, hasRec := topRecorded[nid]
		if !hasRec {
			if levelByNode[nid] < earliestStop {
				mismatches = append(mismatches, ReplayMismatch{NodeID: nid, Expected: "TraceEvent", Actual: "missing_event"})
			}
			continue
		}
		recOut := asMap(recEv["outcome"])

		if unverifiableSet[nid] {
			unverifiable++
			unverifiableIDs = append(unverifiableIDs, nid)
			outcomes[nid] = recOut
			if asString(recOut["kind"]) == "Produced" {
				values[nid] = recOut["value"]
			}
			continue
		}

		nType := asString(node["type"])
		var desc *ExecutorDescriptor
		portSpecByName := make(map[string]PortSpec)
		if nType == "host" && opts.Registry != nil {
			if d, ok := opts.Registry[asString(node["kind"])]; ok {
				dc := d
				desc = &dc
				for _, p := range d.Inputs {
					portSpecByName[p.Name] = p
				}
			}
		}

		bound := make(map[string]any)
		var boundNames []any
		upOutcomeMap := make(map[string]any)
		skipDue := ""
		ownerPorts := map[string]bool{}
		if nType == "host" {
			ownerPorts = ownerPortsForHost(node, opts.Registry)
		}
		ownerFromAwait := make(map[string]bool)

		for _, e := range incoming[nid] {
			from := asString(e["from"])
			toPort := asString(e["toPort"])
			up := outcomes[from]
			srcNode := byID[from]
			if up == nil {
				upOutcomeMap[toPort] = "Missing"
			} else {
				upOutcomeMap[toPort] = asString(up["kind"])
			}
			pSpec, hasPS := portSpecByName[toPort]
			required := !hasPS || !pSpec.Optional
			isOwner := ownerPorts[toPort]
			if isOwner && srcNode != nil && asString(srcNode["type"]) == "await" {
				awVal, hasAw := srcNode["awaiting"]
				if isAllowedHumanChannel(asString(awVal), hasAw && awVal != nil, opts.HumanChannels) {
					ownerFromAwait[toPort] = true
				}
			}
			if up == nil {
				if required && !isOwner && skipDue == "" {
					skipDue = "UnboundRequiredPort"
				}
			} else {
				switch asString(up["kind"]) {
				case "Produced":
					if v, ok := values[from]; ok {
						bound[toPort] = v
					} else {
						bound[toPort] = up["value"]
					}
					boundNames = append(boundNames, toPort)
				case "Failed":
					if required && !isOwner {
						skipDue = "UpstreamFailed"
					}
				case "Skipped":
					if required && !isOwner && skipDue == "" {
						skipDue = "UpstreamSkipped"
					}
				}
			}
		}

		if nType == "expr" {
			var computed map[string]any
			if readyExpr, hasReady := node["ready"]; hasReady && readyExpr != nil {
				gateData := make(map[string]any, len(bound)+1)
				for k, v := range bound {
					gateData[k] = v
				}
				gateData["$"] = map[string]any{"bound": boundNames, "outcome": upOutcomeMap}
				ok, err := EvalPredicate(readyExpr, gateData)
				if err != nil {
					computed = map[string]any{"kind": "Failed", "code": "invalid_expression", "message": err.Error()}
				} else if !ok {
					computed = map[string]any{"kind": "Skipped", "reason": "PredicateFalse"}
				} else if v, err := EvalJSONLogic(node["expr"], bound); err != nil {
					computed = map[string]any{"kind": "Failed", "code": "invalid_expression", "message": err.Error()}
				} else {
					d, _ := SHA256ValueDigest(v)
					computed = map[string]any{"kind": "Produced", "value": v, "digest": d}
				}
			} else if skipDue != "" {
				computed = map[string]any{"kind": "Skipped", "reason": skipDue}
			} else if v, err := EvalJSONLogic(node["expr"], bound); err != nil {
				computed = map[string]any{"kind": "Failed", "code": "invalid_expression", "message": err.Error()}
			} else {
				d, _ := SHA256ValueDigest(v)
				computed = map[string]any{"kind": "Produced", "value": v, "digest": d}
			}

			ck := asString(computed["kind"])
			rk := asString(recOut["kind"])
			if ck != rk {
				mismatches = append(mismatches, ReplayMismatch{NodeID: nid, Expected: rk, Actual: ck})
			} else if ck == "Produced" {
				if asString(computed["digest"]) != asString(recOut["digest"]) {
					mismatches = append(mismatches, ReplayMismatch{NodeID: nid, Expected: asString(recOut["digest"]), Actual: asString(computed["digest"])})
				} else {
					recomputed++
				}
				values[nid] = computed["value"]
			} else if ck == "Skipped" {
				if asString(computed["reason"]) != asString(recOut["reason"]) {
					mismatches = append(mismatches, ReplayMismatch{NodeID: nid, Expected: asString(recOut["reason"]), Actual: asString(computed["reason"])})
				} else {
					recomputed++
				}
			} else if ck == "Failed" {
				if asString(computed["code"]) != asString(recOut["code"]) {
					mismatches = append(mismatches, ReplayMismatch{NodeID: nid, Expected: asString(recOut["code"]), Actual: asString(computed["code"])})
				} else {
					recomputed++
				}
			}
			outcomes[nid] = computed
			continue
		}

		if nType == "param" {
			pName := asString(node["name"])
			liveVal, hasLive := opts.Params[pName]
			if !hasLive {
				liveVal, hasLive = opts.Env[pName]
			}
			if asString(recOut["kind"]) == "Produced" {
				checkVal := recOut["value"]
				if hasLive {
					checkVal = liveVal
				}
				ad, _ := SHA256ValueDigest(checkVal)
				if ad != asString(recOut["digest"]) {
					mismatches = append(mismatches, ReplayMismatch{NodeID: nid, Expected: asString(recOut["digest"]), Actual: ad})
				} else {
					consistent++
				}
				values[nid] = checkVal
			} else {
				consistent++
			}
			outcomes[nid] = recOut
			continue
		}

		if nType == "host" {
			var dTrust TrustTier
			if desc != nil {
				dTrust = desc.Trust
			}
			eff := EffectiveHostTrust(dTrust, TrustTier(asString(node["trust"])))
			hasGrant := nodeShapes[nid] != "" && grants[nodeShapes[nid]]
			expectedSkip := ""
			hasAffirmative := false
			for pName := range ownerPorts {
				ans, hasAns := bound[pName]
				if hasAns && isValidApprovalAnswer(ans) {
					if approved, _ := asMap(ans)["approved"].(bool); !approved {
						expectedSkip = "OwnerDenied"
						break
					} else if ownerFromAwait[pName] {
						hasAffirmative = true
					}
				}
			}
			if expectedSkip == "" && (eff == TrustT2 || eff == TrustT3) && !hasGrant && !hasAffirmative {
				if asString(recOut["kind"]) == "Produced" {
					mismatches = append(mismatches, ReplayMismatch{NodeID: nid, Expected: "Skipped(unauthorized_t2)", Actual: "Produced"})
					outcomes[nid] = recOut
					continue
				}
			}
			if expectedSkip == "" {
				if readyExpr, hasReady := node["ready"]; hasReady && readyExpr != nil {
					gateData := make(map[string]any, len(bound)+1)
					for k, v := range bound {
						gateData[k] = v
					}
					gateData["$"] = map[string]any{"bound": boundNames, "outcome": upOutcomeMap}
					if ok, err := EvalPredicate(readyExpr, gateData); err == nil && !ok {
						expectedSkip = "PredicateFalse"
					}
				} else {
					hostSkip := skipDue
					if hostSkip == "" && desc != nil {
						for _, pSpec := range desc.Inputs {
							if !pSpec.Optional && !pSpec.OwnerAnswer {
								if _, ok := bound[pSpec.Name]; !ok {
									hostSkip = "UnboundRequiredPort"
									break
								}
							}
						}
					}
					if hostSkip != "" {
						expectedSkip = hostSkip
					}
				}
			}
			if expectedSkip != "" {
				if asString(recOut["kind"]) != "Skipped" || asString(recOut["reason"]) != expectedSkip {
					actual := asString(recOut["kind"])
					if actual == "Skipped" {
						actual = "Skipped:" + asString(recOut["reason"])
					}
					mismatches = append(mismatches, ReplayMismatch{NodeID: nid, Expected: "Skipped:" + expectedSkip, Actual: actual})
				} else {
					recomputed++
				}
				outcomes[nid] = recOut
				continue
			}
		}

		if asString(recOut["kind"]) == "Produced" {
			ad, _ := SHA256ValueDigest(recOut["value"])
			if ad != asString(recOut["digest"]) {
				mismatches = append(mismatches, ReplayMismatch{NodeID: nid, Expected: asString(recOut["digest"]), Actual: ad})
			} else {
				consistent++
			}
			values[nid] = recOut["value"]
		} else {
			consistent++
		}
		outcomes[nid] = recOut
	}

	outputs := make(map[string]any)
	var outNodeIDs []string
	outSpec := asMap(flow["outputs"])
	if len(outSpec) > 0 {
		for k, rawNID := range outSpec {
			nid := asString(rawNID)
			outNodeIDs = append(outNodeIDs, nid)
			if v, ok := values[nid]; ok {
				outputs[k] = v
			}
		}
	} else {
		for _, rt := range asSlice(flow["targets"]) {
			nid := asString(rt)
			outNodeIDs = append(outNodeIDs, nid)
			if v, ok := values[nid]; ok {
				outputs[nid] = v
			}
		}
	}

	outDigestStatus := "match"
	anyUnverif := false
	for _, nid := range outNodeIDs {
		if unverifiableSet[nid] {
			anyUnverif = true
			break
		}
	}
	if anyUnverif {
		outDigestStatus = "unverifiable"
	} else {
		recompOut, _ := SHA256ValueDigest(outputs)
		if recompOut != asString(recordedTrace["outputsDigest"]) {
			outDigestStatus = "mismatch"
			mismatches = append(mismatches, ReplayMismatch{
				NodeID:   "$outputs",
				Expected: asString(recordedTrace["outputsDigest"]),
				Actual:   recompOut,
			})
		}
	}

	verified := recomputed + consistent
	noMismatch := len(mismatches) == 0
	var res RunResult
	if noMismatch {
		hasNonProd := false
		for _, re := range asSlice(recordedTrace["events"]) {
			em := asMap(re)
			if len(asSlice(em["path"])) == 1 && asString(asMap(em["outcome"])["kind"]) != "Produced" {
				hasNonProd = true
				break
			}
		}
		if len(asSlice(recordedTrace["shortfalls"])) > 0 || hasNonProd {
			res = RunResult{Status: "Partial", Outputs: outputs, Trace: recordedTrace}
		} else {
			res = RunResult{Status: "Ok", Outputs: outputs, Trace: recordedTrace}
		}
	} else {
		res = RunResult{Status: "Failed", Code: "replay_mismatch", Message: fmt.Sprintf("Replay detected %d mismatch(es).", len(mismatches)), Trace: recordedTrace}
	}

	return ReplayResult{
		Result:              res,
		DigestMatch:         noMismatch,
		NoMismatch:          noMismatch,
		Recomputed:          recomputed,
		Consistent:          consistent,
		Verified:            verified,
		Unverifiable:        unverifiable,
		Mismatched:          len(mismatches),
		UnverifiableNodeIDs: unverifiableIDs,
		OutputsDigest:       outDigestStatus,
		Mismatches:          mismatches,
	}, nil
}
