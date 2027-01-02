// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

package runrail

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"sort"
	"strings"
)

// SHA256String hashes a raw string and returns "sha256:<64-hex>".
func SHA256String(s string) string {
	sum := sha256.Sum256([]byte(s))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// SHA256ValueDigest hashes a JSON value via RFC 8785 JCS and returns "sha256:<64-hex>".
func SHA256ValueDigest(v any) (string, error) {
	c, err := CanonicalJSON(v)
	if err != nil {
		return "", err
	}
	return SHA256String(c), nil
}

// SignSuspensionHMAC computes "hmac-sha256:<64-hex>" over suspensionDigest using secret.
func SignSuspensionHMAC(suspensionDigest string, secret []byte) string {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(suspensionDigest))
	return "hmac-sha256:" + hex.EncodeToString(mac.Sum(nil))
}

// VerifySuspensionHMAC performs constant-time verification of a suspension HMAC signature.
func VerifySuspensionHMAC(suspensionDigest, signature string, secret []byte) bool {
	expected := SignSuspensionHMAC(suspensionDigest, secret)
	return subtle.ConstantTimeCompare([]byte(expected), []byte(signature)) == 1
}

// ComputeSuspensionDigest hashes a Suspension map (excluding suspensionDigest and signature).
func ComputeSuspensionDigest(susp map[string]any) (string, error) {
	clean := make(map[string]any, len(susp))
	for k, v := range susp {
		if k == "suspensionDigest" || k == "signature" {
			continue
		}
		clean[k] = v
	}
	c, err := CanonicalJSON(clean)
	if err != nil {
		return "", err
	}
	return SHA256String("suspension|" + c), nil
}

// RedactString replaces all occurrences of known secret values (longest first) with "[REDACTED:Secret]".
func RedactString(text string, secrets map[string]bool) string {
	if len(secrets) == 0 || len(text) == 0 {
		return text
	}
	ordered := make([]string, 0, len(secrets))
	for s := range secrets {
		if len(s) > 0 {
			ordered = append(ordered, s)
		}
	}
	sort.Slice(ordered, func(i, j int) bool { return len(ordered[i]) > len(ordered[j]) })
	out := text
	for _, s := range ordered {
		if strings.Contains(out, s) {
			out = strings.ReplaceAll(out, s, "[REDACTED:Secret]")
		}
	}
	return out
}

// RedactValue recursively redacts secret strings inside any JSON value.
func RedactValue(v any, secrets map[string]bool) any {
	if len(secrets) == 0 || v == nil {
		return v
	}
	switch x := v.(type) {
	case string:
		return RedactString(x, secrets)
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = RedactValue(item, secrets)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			out[k] = RedactValue(val, secrets)
		}
		return out
	default:
		return v
	}
}

// ComputeNodeShapes computes per-node recursive Merkle shapes from a raw JSON flow object.
func ComputeNodeShapes(flow map[string]any) (map[string]string, error) {
	nodes := asSlice(flow["nodes"])
	edges := asSlice(flow["edges"])

	byID := make(map[string]map[string]any, len(nodes))
	nodeIDs := make([]string, 0, len(nodes))
	for _, rawN := range nodes {
		m := asMap(rawN)
		id := asString(m["id"])
		byID[id] = m
		nodeIDs = append(nodeIDs, id)
	}

	type feeder struct {
		from   string
		toPort string
	}
	feeders := make(map[string][]feeder, len(nodes))
	for _, rawE := range edges {
		e := asMap(rawE)
		to := asString(e["to"])
		feeders[to] = append(feeders[to], feeder{
			from:   asString(e["from"]),
			toPort: asString(e["toPort"]),
		})
	}
	for id := range feeders {
		fs := feeders[id]
		sort.Slice(fs, func(i, j int) bool {
			if c := compareUTF16(fs[i].from, fs[j].from); c != 0 {
				return c < 0
			}
			return compareUTF16(fs[i].toPort, fs[j].toPort) < 0
		})
		feeders[id] = fs
	}

	out := make(map[string]string, len(nodes))
	open := make(map[string]bool)

	var shape func(id string) (string, error)
	shape = func(id string) (string, error) {
		if existing, ok := out[id]; ok {
			return existing, nil
		}
		node, exists := byID[id]
		if !exists {
			return SHA256String("missing:" + id), nil
		}
		if open[id] {
			return SHA256String("cycle:" + id), nil
		}
		open[id] = true
		own, err := CanonicalJSON(canonicalNodeMap(node))
		if err != nil {
			delete(open, id)
			return "", err
		}

		var upParts []string
		for _, f := range feeders[id] {
			s, err := shape(f.from)
			if err != nil {
				delete(open, id)
				return "", err
			}
			upParts = append(upParts, f.toPort+"<-"+s)
		}
		up := strings.Join(upParts, ",")

		var afterIDs []string
		for _, a := range asSlice(node["after"]) {
			afterIDs = append(afterIDs, asString(a))
		}
		sort.Slice(afterIDs, func(i, j int) bool { return compareUTF16(afterIDs[i], afterIDs[j]) < 0 })
		var orderParts []string
		for _, dep := range afterIDs {
			s, err := shape(dep)
			if err != nil {
				delete(open, id)
				return "", err
			}
			orderParts = append(orderParts, "after<-"+s)
		}
		order := strings.Join(orderParts, ",")
		delete(open, id)

		pre := own + "|" + up
		if order != "" {
			pre += "|" + order
		}
		res := SHA256String(pre)
		out[id] = res
		return res, nil
	}

	for _, id := range nodeIDs {
		if _, err := shape(id); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// ComputeDocumentPreimage builds the canonical Merkle documentDigest preimage string
// matching `spec/v1/CANONICALIZATION.md` and `ext/viaalink-reflow/src/digest.ts`.
func ComputeDocumentPreimage(flow map[string]any, subflows map[string]map[string]any, open map[string]bool) (string, error) {
	if open == nil {
		open = make(map[string]bool)
	}
	shapes, err := ComputeNodeShapes(flow)
	if err != nil {
		return "", err
	}

	var targets []string
	for _, t := range asSlice(flow["targets"]) {
		targets = append(targets, asString(t))
	}
	sort.Slice(targets, func(i, j int) bool { return compareUTF16(targets[i], targets[j]) < 0 })
	var targetParts []string
	for _, t := range targets {
		sh, ok := shapes[t]
		if !ok {
			sh = SHA256String("missing:" + t)
		}
		targetParts = append(targetParts, t+"="+sh)
	}
	targetsPart := strings.Join(targetParts, ",")

	calls := reachableCallsIn(flow)
	sort.Slice(calls, func(i, j int) bool { return compareUTF16(calls[i], calls[j]) < 0 })
	var callParts []string
	for _, name := range calls {
		if open[name] {
			callParts = append(callParts, name+"="+SHA256String("cycle:"+name))
			continue
		}
		callee := subflows[name]
		if callee == nil {
			callParts = append(callParts, name+"="+SHA256String("missing:"+name))
			continue
		}
		nextOpen := make(map[string]bool, len(open)+1)
		for k, v := range open {
			nextOpen[k] = v
		}
		nextOpen[name] = true
		d, err := ComputeDocumentDigest(callee, subflows, nextOpen)
		if err != nil {
			return "", err
		}
		callParts = append(callParts, name+"="+d)
	}
	callsPart := strings.Join(callParts, ",")

	// deliver
	rawDeliver := asSlice(flow["deliver"])
	delivers := make([]map[string]any, 0, len(rawDeliver))
	for _, d := range rawDeliver {
		delivers = append(delivers, asMap(d))
	}
	sort.Slice(delivers, func(i, j int) bool {
		return compareUTF16(asString(delivers[i]["node"]), asString(delivers[j]["node"])) < 0
	})
	var deliverParts []string
	for _, d := range delivers {
		nodeID := asString(d["node"])
		nodeShape, ok := shapes[nodeID]
		if !ok {
			nodeShape = SHA256String("missing:" + nodeID)
		}
		expectStr := ""
		if exp, has := d["expect"]; has && exp != nil {
			expectStr, err = CanonicalJSON(exp)
			if err != nil {
				return "", err
			}
		}
		becauseStr := ""
		if b, has := d["because"]; has && b != nil {
			becauseStr, err = CanonicalJSON(b)
			if err != nil {
				return "", err
			}
		}
		deliverParts = append(deliverParts, nodeID+"="+nodeShape+":"+expectStr+":"+becauseStr)
	}
	deliverPart := ""
	if len(deliverParts) > 0 {
		deliverPart = "|deliver:" + strings.Join(deliverParts, ",")
	}

	// outputs
	outputsMap := asMap(flow["outputs"])
	outKeys := make([]string, 0, len(outputsMap))
	for k := range outputsMap {
		outKeys = append(outKeys, k)
	}
	sort.Slice(outKeys, func(i, j int) bool { return compareUTF16(outKeys[i], outKeys[j]) < 0 })
	var outputParts []string
	for _, k := range outKeys {
		v := asString(outputsMap[k])
		sh, ok := shapes[v]
		if !ok {
			sh = SHA256String("missing:" + v)
		}
		outputParts = append(outputParts, k+"="+v+"="+sh)
	}
	outputsPart := ""
	if len(outputParts) > 0 {
		outputsPart = "|outputs:" + strings.Join(outputParts, ",")
	}

	// env (required, secrets, defaults)
	rawEnv := asSlice(flow["env"])
	var reqEnv, secretEnv []string
	type defEntry struct {
		name string
		val  any
	}
	var defEntries []defEntry
	for _, rawE := range rawEnv {
		e := asMap(rawE)
		name := asString(e["name"])
		if req, ok := e["required"].(bool); ok && req {
			reqEnv = append(reqEnv, name)
		}
		if asString(e["type"]) == "Secret" {
			secretEnv = append(secretEnv, name)
		} else if defVal, has := e["default"]; has {
			defEntries = append(defEntries, defEntry{name: name, val: defVal})
		}
	}
	sort.Slice(reqEnv, func(i, j int) bool { return compareUTF16(reqEnv[i], reqEnv[j]) < 0 })
	sort.Slice(secretEnv, func(i, j int) bool { return compareUTF16(secretEnv[i], secretEnv[j]) < 0 })
	sort.Slice(defEntries, func(i, j int) bool { return compareUTF16(defEntries[i].name, defEntries[j].name) < 0 })

	envPart := ""
	if len(reqEnv) > 0 {
		envPart = "|env:" + strings.Join(reqEnv, ",")
	}
	secretsPart := ""
	if len(secretEnv) > 0 {
		secretsPart = "|secrets:" + strings.Join(secretEnv, ",")
	}
	defaultsPart := ""
	if len(defEntries) > 0 {
		var dp []string
		for _, de := range defEntries {
			c, err := CanonicalJSON(de.val)
			if err != nil {
				return "", err
			}
			dp = append(dp, de.name+"="+c)
		}
		defaultsPart = "|defaults:" + strings.Join(dp, ",")
	}

	return "document|" + asString(flow["id"]) + "|" + targetsPart + "|" + callsPart + deliverPart + outputsPart + envPart + secretsPart + defaultsPart, nil
}

// ComputeDocumentDigest hashes ComputeDocumentPreimage with SHA-256.
func ComputeDocumentDigest(flow map[string]any, subflows map[string]map[string]any, open map[string]bool) (string, error) {
	pre, err := ComputeDocumentPreimage(flow, subflows, open)
	if err != nil {
		return "", err
	}
	return SHA256String(pre), nil
}

func canonicalNodeMap(node map[string]any) map[string]any {
	t := asString(node["type"])
	if t != "forEach" && t != "repeat" {
		return node
	}
	cp := make(map[string]any, len(node))
	for k, v := range node {
		cp[k] = v
	}
	cp["body"] = canonicalBodyMap(asMap(node["body"]))
	return cp
}

func canonicalBodyMap(body map[string]any) map[string]any {
	rawNodes := asSlice(body["nodes"])
	nodes := make([]map[string]any, 0, len(rawNodes))
	for _, rn := range rawNodes {
		nodes = append(nodes, canonicalNodeMap(asMap(rn)))
	}
	sort.Slice(nodes, func(i, j int) bool {
		return compareUTF16(asString(nodes[i]["id"]), asString(nodes[j]["id"])) < 0
	})
	nodesAny := make([]any, len(nodes))
	for i, n := range nodes {
		nodesAny[i] = n
	}

	rawEdges := asSlice(body["edges"])
	edges := make([]map[string]any, 0, len(rawEdges))
	for _, re := range rawEdges {
		edges = append(edges, asMap(re))
	}
	sort.Slice(edges, func(i, j int) bool {
		if c := compareUTF16(asString(edges[i]["from"]), asString(edges[j]["from"])); c != 0 {
			return c < 0
		}
		if c := compareUTF16(asString(edges[i]["to"]), asString(edges[j]["to"])); c != 0 {
			return c < 0
		}
		return compareUTF16(asString(edges[i]["toPort"]), asString(edges[j]["toPort"])) < 0
	})
	edgesAny := make([]any, len(edges))
	for i, e := range edges {
		edgesAny[i] = e
	}

	rawTargets := asSlice(body["targets"])
	targets := make([]string, 0, len(rawTargets))
	for _, rt := range rawTargets {
		targets = append(targets, asString(rt))
	}
	sort.Slice(targets, func(i, j int) bool { return compareUTF16(targets[i], targets[j]) < 0 })
	targetsAny := make([]any, len(targets))
	for i, t := range targets {
		targetsAny[i] = t
	}

	return map[string]any{
		"nodes":   nodesAny,
		"edges":   edgesAny,
		"targets": targetsAny,
	}
}

func reachableCallsIn(flow map[string]any) []string {
	nodes := asSlice(flow["nodes"])
	edges := asSlice(flow["edges"])
	byID := make(map[string]map[string]any, len(nodes))
	preds := make(map[string][]string, len(nodes))
	for _, rn := range nodes {
		m := asMap(rn)
		id := asString(m["id"])
		byID[id] = m
		for _, a := range asSlice(m["after"]) {
			preds[id] = append(preds[id], asString(a))
		}
	}
	for _, re := range edges {
		e := asMap(re)
		to := asString(e["to"])
		preds[to] = append(preds[to], asString(e["from"]))
	}

	var q []string
	for _, t := range asSlice(flow["targets"]) {
		q = append(q, asString(t))
	}
	for _, v := range asMap(flow["outputs"]) {
		q = append(q, asString(v))
	}
	for _, d := range asSlice(flow["deliver"]) {
		q = append(q, asString(asMap(d)["node"]))
	}

	seen := make(map[string]bool)
	for len(q) > 0 {
		id := q[0]
		q = q[1:]
		if seen[id] {
			continue
		}
		seen[id] = true
		q = append(q, preds[id]...)
	}

	callSet := make(map[string]bool)
	for id := range seen {
		n := byID[id]
		if n == nil {
			continue
		}
		switch asString(n["type"]) {
		case "call":
			callSet[asString(n["flow"])] = true
		case "forEach", "repeat":
			for _, c := range reachableCallsIn(asMap(n["body"])) {
				callSet[c] = true
			}
		}
	}
	out := make([]string, 0, len(callSet))
	for c := range callSet {
		out = append(out, c)
	}
	return out
}

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return map[string]any{}
}

func asSlice(v any) []any {
	if s, ok := v.([]any); ok {
		return s
	}
	return nil
}

func asString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}
