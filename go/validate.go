// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

package runrail

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
)

// TrustTier represents Runrail's 4-level trust classification.
type TrustTier string

const (
	TrustT0 TrustTier = "T0"
	TrustT1 TrustTier = "T1"
	TrustT2 TrustTier = "T2"
	TrustT3 TrustTier = "T3"
)

var trustRank = map[TrustTier]int{
	TrustT0: 0,
	TrustT1: 1,
	TrustT2: 2,
	TrustT3: 3,
}

// EffectiveHostTrust returns max(descriptorTrust, nodeTrust): a flow may raise trust, never lower it.
func EffectiveHostTrust(descriptorTrust, nodeTrust TrustTier) TrustTier {
	if descriptorTrust == "" {
		descriptorTrust = TrustT0
	}
	if nodeTrust == "" {
		nodeTrust = TrustT0
	}
	if trustRank[descriptorTrust] >= trustRank[nodeTrust] {
		return descriptorTrust
	}
	return nodeTrust
}

// PortSpec describes an input or output port on a host executor descriptor.
type PortSpec struct {
	Name        string `json:"name"`
	SchemaID    string `json:"schemaId"`
	Optional    bool   `json:"optional,omitempty"`
	OwnerAnswer bool   `json:"ownerAnswer,omitempty"`
}

// ExecutorDescriptor describes a host operation in the registry.
type ExecutorDescriptor struct {
	Kind        string     `json:"kind"`
	Version     string     `json:"version,omitempty"`
	Description string     `json:"description,omitempty"`
	Trust       TrustTier  `json:"trust"`
	Idempotent  bool       `json:"idempotent,omitempty"`
	Inputs      []PortSpec `json:"inputs"`
	Output      PortSpec   `json:"output"`
}

// CatalogEntry pairs an authoritative ExecutorDescriptor with its HostExecutor.
type CatalogEntry struct {
	Descriptor ExecutorDescriptor
	Execute    HostExecutor
}

// Catalog maps host operation kinds to their authoritative descriptor and executor.
type Catalog map[string]CatalogEntry

// MergeCatalogRegistry merges a Catalog with an optional Registry fail-closed:
// an opts.Registry override can never lower a catalog descriptor's trust floor or flip idempotent to true.
func MergeCatalogRegistry(catalog Catalog, registry map[string]ExecutorDescriptor) map[string]ExecutorDescriptor {
	if catalog == nil {
		return registry
	}
	merged := make(map[string]ExecutorDescriptor, len(catalog)+len(registry))
	for k, entry := range catalog {
		merged[k] = entry.Descriptor
	}
	for k, ov := range registry {
		if catDesc, ok := merged[k]; ok {
			mergedDesc := ov
			mergedDesc.Trust = EffectiveHostTrust(catDesc.Trust, ov.Trust)
			mergedDesc.Idempotent = catDesc.Idempotent && ov.Idempotent
			merged[k] = mergedDesc
		} else {
			merged[k] = ov
		}
	}
	return merged
}

// ValidationIssue represents a single Phase 1 static validation error or warning.
type ValidationIssue struct {
	Code     string         `json:"code"`
	Severity string         `json:"severity"`
	Pattern  string         `json:"pattern,omitempty"`
	NodeID   string         `json:"nodeId,omitempty"`
	Path     []string       `json:"path,omitempty"`
	Edge     map[string]any `json:"edge,omitempty"`
	Message  string         `json:"message"`
}

// ExecutionPlan is the Phase 2 deterministic topological execution plan.
type ExecutionPlan struct {
	DocumentDigest string         `json:"documentDigest"`
	OrderedNodeIDs []string       `json:"orderedNodeIds"`
	Levels         [][]string     `json:"levels"`
	SeqByNodeID    map[string]int `json:"seqByNodeId"`
	PrunedNodeIDs  []string       `json:"prunedNodeIds"`
}

// ValidationResult is returned by ValidateAndPlan / ValidateFlow.
type ValidationResult struct {
	Valid  bool              `json:"valid"`
	Issues []ValidationIssue `json:"issues"`
	Plan   *ExecutionPlan    `json:"plan,omitempty"`
}

// ValidateOptions configures Phase 1 validation and Phase 2 planning.
type ValidateOptions struct {
	Catalog                Catalog
	Registry               map[string]ExecutorDescriptor
	Subflows               map[string]map[string]any
	Env                    map[string]any
	StandingGrants         []string
	HumanChannels          []string
	SkipEnvCheck           bool
	AllowUnregisteredHosts bool
}

// Single source of truth identifier regexes matching spec/v1/flow.schema.json.
const (
	NodeIDPattern   = `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`
	NamePattern     = `^[A-Za-z_][A-Za-z0-9_.-]{0,63}$`
	FlowNamePattern = `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$`
)

var (
	nodeIDRe   = regexp.MustCompile(NodeIDPattern)
	nameRe     = regexp.MustCompile(NamePattern)
	flowNameRe = regexp.MustCompile(FlowNamePattern)
)

var forbiddenHumanChannels = map[string]bool{
	"webhook":  true,
	"external": true,
	"callback": true,
}

var precedenceRank = map[string]int{
	"invalid_node_id":        1,
	"duplicate_node_id":      1,
	"invalid_repeat_bound":   1,
	"invalid_foreach_limit":  1,
	"invalid_env_name":       1,
	"invalid_port_name":      1,
	"invalid_output_name":    1,
	"invalid_flow_name":      1,
	"call_cycle":             2,
	"call_unresolved":        2,
	"call_pin_form":          2,
	"call_pin_mismatch":      2,
	"await_in_call":          2,
	"await_in_body":          2,
	"unknown_kind":           3,
	"unknown_target":         4,
	"unknown_node":           4,
	"unknown_port":           5,
	"schema_mismatch":        6,
	"decision_not_an_answer": 7,
	"unbound_required_port":  8,
	"missing_owner_answer":   9,
	"retry_on_gated_action":  9,
	"secret_default":         10,
	"missing_required_env":   10,
	"unknown_deliver_node":   11,
	"cycle":                  12,
	"unreachable":            13,
}

// AssertValidHumanChannels refuses webhook/external/callback as human approval channels (ADR-0004 RFC G).
func AssertValidHumanChannels(channels []string) error {
	for _, ch := range channels {
		if forbiddenHumanChannels[ch] || strings.HasPrefix(ch, "webhook:") {
			return fmt.Errorf("invalid humanChannels configuration: '%s' cannot be registered as a human approval channel (ADR-0004 RFC G)", ch)
		}
	}
	return nil
}

func isAllowedHumanChannel(awaiting string, hasAwaiting bool, humanChannels []string) bool {
	if !hasAwaiting || awaiting == "" || awaiting == "approval" {
		return true
	}
	for _, ch := range humanChannels {
		if ch == awaiting {
			return true
		}
	}
	return false
}

func producerSchemaOf(node map[string]any, reg map[string]ExecutorDescriptor) string {
	switch asString(node["type"]) {
	case "host":
		if reg != nil {
			if d, ok := reg[asString(node["kind"])]; ok {
				return d.Output.SchemaID
			}
		}
		return ""
	case "param":
		return asString(node["schemaId"])
	case "expr":
		if s := asString(node["schemaId"]); s != "" {
			return s
		}
		return "Any@1"
	case "await":
		return asString(node["schemaId"])
	default:
		return ""
	}
}

func hasAwaitNode(body map[string]any, subflows map[string]map[string]any, seen map[string]bool) string {
	if body == nil {
		return ""
	}
	for _, rn := range asSlice(body["nodes"]) {
		n := asMap(rn)
		switch asString(n["type"]) {
		case "await":
			return asString(n["id"])
		case "forEach", "repeat":
			if hit := hasAwaitNode(asMap(n["body"]), subflows, seen); hit != "" {
				return hit
			}
		case "call":
			fn := asString(n["flow"])
			if subflows != nil && subflows[fn] != nil && !seen[fn] {
				seen[fn] = true
				if hit := hasAwaitNode(subflows[fn], subflows, seen); hit != "" {
					return hit
				}
			}
		}
	}
	return ""
}

func directCalledFlows(body map[string]any) []string {
	var out []string
	if body == nil {
		return out
	}
	for _, rn := range asSlice(body["nodes"]) {
		n := asMap(rn)
		switch asString(n["type"]) {
		case "call":
			out = append(out, asString(n["flow"]))
		case "forEach", "repeat":
			out = append(out, directCalledFlows(asMap(n["body"]))...)
		}
	}
	return out
}

func findCallCycle(flowName string, subflows map[string]map[string]any, stack []string) []string {
	for _, s := range stack {
		if s == flowName {
			return append(append([]string{}, stack...), flowName)
		}
	}
	callee := subflows[flowName]
	if callee == nil {
		return nil
	}
	nextStack := append(append([]string{}, stack...), flowName)
	for _, next := range directCalledFlows(callee) {
		if cyc := findCallCycle(next, subflows, nextStack); cyc != nil {
			return cyc
		}
	}
	return nil
}

func isIntNumber(v any) (int, bool) {
	switch x := v.(type) {
	case int:
		return x, true
	case int64:
		return int(x), true
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) || math.Trunc(x) != x {
			return 0, false
		}
		return int(x), true
	default:
		return 0, false
	}
}

func validateBody(
	body map[string]any,
	opts ValidateOptions,
	issues *[]ValidationIssue,
	nodePath []string,
	rootFlowID string,
	enclosingGrant bool,
	callStack []string,
	calleeMemo map[string]bool,
) (map[string]map[string]any, error) {
	prefix := ""
	if len(nodePath) > 0 {
		prefix = strings.Join(nodePath, ".") + "."
	}
	makePath := func(id string) []string {
		if len(nodePath) == 0 {
			return nil
		}
		p := make([]string, len(nodePath)+1)
		copy(p, nodePath)
		p[len(nodePath)] = id
		return p
	}

	byID := make(map[string]map[string]any)
	nodesRaw, okN := body["nodes"].([]any)
	edgesRaw, okE := body["edges"].([]any)
	targetsRaw, okT := body["targets"].([]any)
	if !okN || !okE || !okT {
		iss := ValidationIssue{
			Code:     "invalid_node_id",
			Severity: "Error",
			Message:  "Flow or nested body must be an object containing arrays 'nodes', 'edges', and 'targets'.",
		}
		if len(nodePath) > 0 {
			iss.NodeID = strings.Join(nodePath, ".")
			iss.Path = append([]string{}, nodePath...)
		}
		*issues = append(*issues, iss)
		return byID, nil
	}

	nodes := make([]map[string]any, 0, len(nodesRaw))
	for _, rn := range nodesRaw {
		node, ok := rn.(map[string]any)
		if !ok {
			*issues = append(*issues, ValidationIssue{
				Code:     "invalid_node_id",
				Severity: "Error",
				Message:  "Every node must be an object with a string 'id'.",
			})
			continue
		}
		id, okID := node["id"].(string)
		if !okID {
			*issues = append(*issues, ValidationIssue{
				Code:     "invalid_node_id",
				Severity: "Error",
				Message:  "Every node must be an object with a string 'id'.",
			})
			continue
		}
		nodes = append(nodes, node)

		if !nodeIDRe.MatchString(id) {
			*issues = append(*issues, ValidationIssue{
				Code:     "invalid_node_id",
				Severity: "Error",
				Pattern:  NodeIDPattern,
				NodeID:   prefix + id,
				Path:     makePath(id),
				Message:  fmt.Sprintf("Node id '%s' must match %s.", id, NodeIDPattern),
			})
		}
		if _, dup := byID[id]; dup {
			*issues = append(*issues, ValidationIssue{
				Code:     "duplicate_node_id",
				Severity: "Error",
				NodeID:   prefix + id,
				Path:     makePath(id),
				Message:  fmt.Sprintf("Duplicate node id '%s'.", id),
			})
		} else {
			byID[id] = node
		}

		nType := asString(node["type"])
		switch nType {
		case "param":
			pName := asString(node["name"])
			if !nameRe.MatchString(pName) {
				*issues = append(*issues, ValidationIssue{
					Code:     "invalid_env_name",
					Severity: "Error",
					Pattern:  NamePattern,
					NodeID:   prefix + id,
					Path:     makePath(id),
					Message:  fmt.Sprintf("Param node '%s' name '%s' must match %s.", id, pName, NamePattern),
				})
			}
		case "call":
			fName := asString(node["flow"])
			if !flowNameRe.MatchString(fName) {
				*issues = append(*issues, ValidationIssue{
					Code:     "invalid_flow_name",
					Severity: "Error",
					Pattern:  FlowNamePattern,
					NodeID:   prefix + id,
					Path:     makePath(id),
					Message:  fmt.Sprintf("Call node '%s' flow name '%s' must match %s.", id, fName, FlowNamePattern),
				})
			}
		case "repeat":
			bound := 10
			validBound := true
			if rawB, has := node["maxTurns"]; has && rawB != nil {
				b, ok := isIntNumber(rawB)
				if !ok || b < 1 {
					validBound = false
				} else {
					bound = b
				}
			}
			if !validBound || bound < 1 {
				*issues = append(*issues, ValidationIssue{
					Code:     "invalid_repeat_bound",
					Severity: "Error",
					NodeID:   prefix + id,
					Path:     makePath(id),
					Message:  fmt.Sprintf("Repeat node '%s' must declare integer maxTurns >= 1.", id),
				})
			}
		case "forEach":
			if rawL, has := node["limit"]; has && rawL != nil {
				l, ok := isIntNumber(rawL)
				if !ok || l < 1 {
					*issues = append(*issues, ValidationIssue{
						Code:     "invalid_foreach_limit",
						Severity: "Error",
						NodeID:   prefix + id,
						Path:     makePath(id),
						Message:  fmt.Sprintf("ForEach node '%s' must declare integer limit >= 1 when specified.", id),
					})
				}
			}
		}
	}

	edges := make([]map[string]any, 0, len(edgesRaw))
	for _, re := range edgesRaw {
		edge := asMap(re)
		edges = append(edges, edge)
		toPort := asString(edge["toPort"])
		toID := asString(edge["to"])
		if !nameRe.MatchString(toPort) {
			*issues = append(*issues, ValidationIssue{
				Code:     "invalid_port_name",
				Severity: "Error",
				Pattern:  NamePattern,
				NodeID:   prefix + toID,
				Path:     makePath(toID),
				Edge:     edge,
				Message:  fmt.Sprintf("Edge port name '%s' must match %s.", toPort, NamePattern),
			})
		}
	}

	grants := make(map[string]bool, len(opts.StandingGrants))
	for _, g := range opts.StandingGrants {
		grants[g] = true
	}
	bodyShapes, err := ComputeNodeShapes(map[string]any{
		"id":      rootFlowID,
		"version": 1,
		"nodes":   nodesRaw,
		"edges":   edgesRaw,
		"targets": targetsRaw,
	})
	if err != nil {
		return byID, err
	}

	for _, node := range nodes {
		id := asString(node["id"])
		nodeShape := bodyShapes[id]
		nodeGranted := enclosingGrant
		if len(nodePath) == 0 {
			nodeGranted = nodeShape != "" && grants[nodeShape]
		}
		nType := asString(node["type"])

		switch nType {
		case "repeat", "forEach":
			subBody := asMap(node["body"])
			if awaitID := hasAwaitNode(subBody, opts.Subflows, map[string]bool{}); awaitID != "" {
				*issues = append(*issues, ValidationIssue{
					Code:     "await_in_body",
					Severity: "Error",
					NodeID:   prefix + id,
					Path:     makePath(id),
					Message:  fmt.Sprintf("%s node '%s' body contains await '%s'; loop bodies cannot suspend in v1.", nType, id, awaitID),
				})
			}
			if _, err := validateBody(subBody, opts, issues, append(append([]string{}, nodePath...), id), rootFlowID, nodeGranted, callStack, calleeMemo); err != nil {
				return byID, err
			}

		case "call":
			if opts.Subflows != nil {
				fName := asString(node["flow"])
				cyc := findCallCycle(fName, opts.Subflows, callStack)
				if cyc != nil {
					*issues = append(*issues, ValidationIssue{
						Code:     "call_cycle",
						Severity: "Error",
						NodeID:   prefix + id,
						Path:     makePath(id),
						Message:  fmt.Sprintf("Call node '%s' forms a recursive call cycle (%s).", id, strings.Join(cyc, " -> ")),
					})
				}
				callee := opts.Subflows[fName]
				if callee == nil {
					*issues = append(*issues, ValidationIssue{
						Code:     "call_unresolved",
						Severity: "Error",
						NodeID:   prefix + id,
						Path:     makePath(id),
						Message:  fmt.Sprintf("Call node '%s' references unresolved flow '%s'.", id, fName),
					})
				} else {
					hasValidPin := false
					if pin := asString(node["pin"]); pin != "" {
						if !strings.HasPrefix(pin, "content:") || strings.TrimSpace(strings.TrimPrefix(pin, "content:")) == "" {
							*issues = append(*issues, ValidationIssue{
								Code:     "call_pin_form",
								Severity: "Error",
								NodeID:   prefix + id,
								Path:     makePath(id),
								Message:  fmt.Sprintf("Call node '%s' pins '%s'; a pin must have the form 'content:<digest>'.", id, pin),
							})
						} else {
							actual, err := ComputeDocumentDigest(callee, opts.Subflows, nil)
							if err != nil {
								return byID, err
							}
							expected := strings.TrimPrefix(pin, "content:")
							if actual != expected {
								*issues = append(*issues, ValidationIssue{
									Code:     "call_pin_mismatch",
									Severity: "Error",
									NodeID:   prefix + id,
									Path:     makePath(id),
									Message:  fmt.Sprintf("Call node '%s' pinned '%s' but '%s' digest is '%s'.", id, expected, fName, actual),
								})
							} else {
								hasValidPin = true
							}
						}
					}
					if awaitID := hasAwaitNode(callee, opts.Subflows, map[string]bool{fName: true}); awaitID != "" {
						*issues = append(*issues, ValidationIssue{
							Code:     "await_in_call",
							Severity: "Error",
							NodeID:   prefix + id,
							Path:     makePath(id),
							Message:  fmt.Sprintf("Call node '%s' invokes '%s' which contains await '%s'; called flows cannot suspend.", id, fName, awaitID),
						})
					}
					callGrantCoversCallee := (enclosingGrant || (len(nodePath) == 0 && nodeShape != "" && grants[nodeShape])) && hasValidPin
					memoKey := fName + ":0"
					if callGrantCoversCallee {
						memoKey = fName + ":1"
					}
					inStack := false
					for _, s := range callStack {
						if s == fName {
							inStack = true
							break
						}
					}
					if cyc == nil && !inStack && !calleeMemo[memoKey] {
						calleeMemo[memoKey] = true
						if _, err := validateBody(
							callee, opts, issues,
							append(append([]string{}, nodePath...), id),
							fName, callGrantCoversCallee,
							append(append([]string{}, callStack...), fName),
							calleeMemo,
						); err != nil {
							return byID, err
						}
					}
				}
			}

		case "host":
			kind := asString(node["kind"])
			desc, hasDesc := opts.Registry[kind]
			if !opts.AllowUnregisteredHosts && (opts.Registry == nil || !hasDesc) {
				*issues = append(*issues, ValidationIssue{
					Code:     "unknown_kind",
					Severity: "Error",
					NodeID:   prefix + id,
					Path:     makePath(id),
					Message:  fmt.Sprintf("Host node '%s' references unregistered kind '%s'.", id, kind),
				})
			} else if hasDesc {
				for _, p := range desc.Inputs {
					if !nameRe.MatchString(p.Name) {
						*issues = append(*issues, ValidationIssue{
							Code:     "invalid_port_name",
							Severity: "Error",
							Pattern:  NamePattern,
							NodeID:   prefix + id,
							Path:     makePath(id),
							Message:  fmt.Sprintf("Executor '%s' port name '%s' must match %s.", kind, p.Name, NamePattern),
						})
					}
				}
			}
		}
	}

	for _, rt := range targetsRaw {
		t := asString(rt)
		if _, ok := byID[t]; !ok {
			*issues = append(*issues, ValidationIssue{
				Code:     "unknown_target",
				Severity: "Error",
				NodeID:   prefix + t,
				Path:     makePath(t),
				Message:  fmt.Sprintf("Target '%s' does not exist in nodes.", t),
			})
		}
	}

	for _, edge := range edges {
		from := asString(edge["from"])
		to := asString(edge["to"])
		if _, ok := byID[from]; !ok {
			*issues = append(*issues, ValidationIssue{
				Code:     "unknown_node",
				Severity: "Error",
				Path:     makePath(from),
				Edge:     edge,
				Message:  fmt.Sprintf("Edge source '%s' does not exist.", from),
			})
		}
		if _, ok := byID[to]; !ok {
			*issues = append(*issues, ValidationIssue{
				Code:     "unknown_node",
				Severity: "Error",
				Path:     makePath(to),
				Edge:     edge,
				Message:  fmt.Sprintf("Edge target '%s' does not exist.", to),
			})
		}
	}

	for _, node := range nodes {
		id := asString(node["id"])
		for _, rd := range asSlice(node["after"]) {
			dep := asString(rd)
			if _, ok := byID[dep]; !ok {
				*issues = append(*issues, ValidationIssue{
					Code:     "unknown_node",
					Severity: "Error",
					NodeID:   prefix + id,
					Path:     makePath(id),
					Message:  fmt.Sprintf("Node '%s' declares after='%s', which does not exist.", id, dep),
				})
			}
		}
	}

	incomingByTarget := make(map[string][]map[string]any)
	for _, edge := range edges {
		to := asString(edge["to"])
		incomingByTarget[to] = append(incomingByTarget[to], edge)
	}

	for _, node := range nodes {
		if asString(node["type"]) != "host" {
			continue
		}
		id := asString(node["id"])
		kind := asString(node["kind"])
		desc, hasDesc := opts.Registry[kind]
		incoming := incomingByTarget[id]
		effTrust := EffectiveHostTrust(desc.Trust, TrustTier(asString(node["trust"])))

		ownerPorts := make(map[string]bool)
		if hasDesc {
			for _, p := range desc.Inputs {
				if p.OwnerAnswer {
					ownerPorts[p.Name] = true
				}
			}
		}
		if (effTrust == TrustT2 || effTrust == TrustT3) && (!hasDesc || len(desc.Inputs) == 0) {
			ownerPorts["approval"] = true
		}

		hasValidOwnerAnswer := false
		for _, edge := range incoming {
			src := byID[asString(edge["from"])]
			toPort := asString(edge["toPort"])
			var pSpec *PortSpec
			if hasDesc {
				for i := range desc.Inputs {
					if desc.Inputs[i].Name == toPort {
						pSpec = &desc.Inputs[i]
						break
					}
				}
			}

			if hasDesc && len(desc.Inputs) > 0 && pSpec == nil {
				*issues = append(*issues, ValidationIssue{
					Code:     "unknown_port",
					Severity: "Error",
					NodeID:   prefix + id,
					Path:     makePath(id),
					Edge:     edge,
					Message:  fmt.Sprintf("Port '%s' is not declared on kind '%s'.", toPort, kind),
				})
			} else if pSpec != nil && src != nil {
				srcSchema := producerSchemaOf(src, opts.Registry)
				if srcSchema != "" && srcSchema != "Any@1" && pSpec.SchemaID != "Any@1" && srcSchema != pSpec.SchemaID {
					*issues = append(*issues, ValidationIssue{
						Code:     "schema_mismatch",
						Severity: "Error",
						NodeID:   prefix + id,
						Path:     makePath(id),
						Edge:     edge,
						Message:  fmt.Sprintf("Edge '%s' (%s) cannot feed port '%s' expecting '%s'.", asString(edge["from"]), srcSchema, toPort, pSpec.SchemaID),
					})
				}
			}

			if ownerPorts[toPort] {
				srcType := ""
				if src != nil {
					srcType = asString(src["type"])
				}
				awVal, hasAw := src["awaiting"]
				awStr := asString(awVal)
				if src == nil || srcType != "await" || !isAllowedHumanChannel(awStr, hasAw && awVal != nil, opts.HumanChannels) {
					*issues = append(*issues, ValidationIssue{
						Code:     "decision_not_an_answer",
						Severity: "Error",
						NodeID:   prefix + id,
						Path:     makePath(id),
						Edge:     edge,
						Message:  fmt.Sprintf("Port '%s' on '%s' requires ownerAnswer=true from an allowlisted human NodeDef.Await.", toPort, id),
					})
				} else {
					hasValidOwnerAnswer = true
				}
			}
		}

		if hasDesc {
			wiredPorts := make(map[string]bool)
			for _, edge := range incoming {
				wiredPorts[asString(edge["toPort"])] = true
			}
			for _, pSpec := range desc.Inputs {
				if !pSpec.Optional && !pSpec.OwnerAnswer && !wiredPorts[pSpec.Name] {
					*issues = append(*issues, ValidationIssue{
						Code:     "unbound_required_port",
						Severity: "Error",
						NodeID:   prefix + id,
						Path:     makePath(id),
						Message:  fmt.Sprintf("Port '%s' on '%s' is required and nothing feeds it.", pSpec.Name, id),
					})
				}
			}
		}

		nodeShape := bodyShapes[id]
		hasShapeGrant := enclosingGrant
		if len(nodePath) == 0 {
			hasShapeGrant = nodeShape != "" && grants[nodeShape]
		}
		if (effTrust == TrustT2 || effTrust == TrustT3) && !hasValidOwnerAnswer && !hasShapeGrant {
			alreadyForged := false
			for _, iss := range *issues {
				if iss.Code == "decision_not_an_answer" && iss.NodeID == prefix+id {
					alreadyForged = true
					break
				}
			}
			if !alreadyForged {
				*issues = append(*issues, ValidationIssue{
					Code:     "missing_owner_answer",
					Severity: "Error",
					NodeID:   prefix + id,
					Path:     makePath(id),
					Message:  fmt.Sprintf("Host node '%s' (%s) requires an await ownerAnswer edge or a shape-bound standing grant.", id, effTrust),
				})
			}
		}

		retries := 0
		if rVal, ok := isIntNumber(node["retries"]); ok {
			retries = rVal
		}
		if (effTrust == TrustT2 || effTrust == TrustT3) && retries > 0 && (!hasDesc || !desc.Idempotent) {
			*issues = append(*issues, ValidationIssue{
				Code:     "retry_on_gated_action",
				Severity: "Error",
				NodeID:   prefix + id,
				Path:     makePath(id),
				Message:  fmt.Sprintf("Host node '%s' (%s) declares retries=%d on non-idempotent kind '%s'.", id, effTrust, retries, kind),
			})
		}
	}

	// Cycle detection inside nested bodies/callees.
	if len(nodePath) > 0 {
		bodyDeps := make(map[string]map[string]bool)
		for _, n := range nodes {
			id := asString(n["id"])
			bodyDeps[id] = make(map[string]bool)
			for _, a := range asSlice(n["after"]) {
				bodyDeps[id][asString(a)] = true
			}
		}
		for _, e := range edges {
			to := asString(e["to"])
			from := asString(e["from"])
			if _, okTo := bodyDeps[to]; okTo {
				if _, okFrom := byID[from]; okFrom {
					bodyDeps[to][from] = true
				}
			}
		}
		color := make(map[string]int)
		var visit func(id string) bool
		visit = func(id string) bool {
			color[id] = 1
			for dep := range bodyDeps[id] {
				if color[dep] == 1 {
					*issues = append(*issues, ValidationIssue{
						Code:     "cycle",
						Severity: "Error",
						NodeID:   prefix + id,
						Path:     makePath(id),
						Message:  fmt.Sprintf("Graph cycle detected inside body/callee involving '%s' and '%s'.", id, dep),
					})
					return true
				}
				if color[dep] == 0 && visit(dep) {
					return true
				}
			}
			color[id] = 2
			return false
		}
		for _, n := range nodes {
			id := asString(n["id"])
			if color[id] == 0 {
				visit(id)
			}
		}
	}

	return byID, nil
}

// ValidateAndPlan runs Phase 1 static validation and Phase 2 deterministic topological planning.
func ValidateAndPlan(flow map[string]any, opts ValidateOptions) (ValidationResult, error) {
	if err := AssertValidHumanChannels(opts.HumanChannels); err != nil {
		return ValidationResult{}, err
	}
	if opts.Catalog != nil {
		opts.Registry = MergeCatalogRegistry(opts.Catalog, opts.Registry)
	}
	var issues []ValidationIssue
	if flow == nil {
		return ValidationResult{Valid: false, Issues: []ValidationIssue{{
			Code: "invalid_flow_name", Severity: "Error", Message: "FlowDefinition must be an object.",
		}}}, nil
	}

	flowID, okID := flow["id"].(string)
	if !okID || !flowNameRe.MatchString(flowID) {
		issues = append(issues, ValidationIssue{
			Code:     "invalid_flow_name",
			Severity: "Error",
			Pattern:  FlowNamePattern,
			Message:  fmt.Sprintf("Flow id '%s' must match %s.", flowID, FlowNamePattern),
		})
	}
	for _, re := range asSlice(flow["env"]) {
		spec := asMap(re)
		eName := asString(spec["name"])
		if !nameRe.MatchString(eName) {
			issues = append(issues, ValidationIssue{
				Code:     "invalid_env_name",
				Severity: "Error",
				Pattern:  NamePattern,
				Message:  fmt.Sprintf("Env parameter name '%s' must match %s.", eName, NamePattern),
			})
		}
	}
	for outName := range asMap(flow["outputs"]) {
		if !nameRe.MatchString(outName) {
			issues = append(issues, ValidationIssue{
				Code:     "invalid_output_name",
				Severity: "Error",
				Pattern:  NamePattern,
				Message:  fmt.Sprintf("Output name '%s' must match %s.", outName, NamePattern),
			})
		}
	}

	byID, err := validateBody(flow, opts, &issues, nil, flowID, false, []string{flowID}, map[string]bool{})
	if err != nil {
		return ValidationResult{}, err
	}

	for outName, rawTarget := range asMap(flow["outputs"]) {
		targetID := asString(rawTarget)
		if _, ok := byID[targetID]; !ok {
			issues = append(issues, ValidationIssue{
				Code:     "unknown_target",
				Severity: "Error",
				NodeID:   targetID,
				Message:  fmt.Sprintf("Output '%s' references unknown node '%s'.", outName, targetID),
			})
		}
	}

	for _, re := range asSlice(flow["env"]) {
		spec := asMap(re)
		eName := asString(spec["name"])
		_, hasDef := spec["default"]
		if asString(spec["type"]) == "Secret" && hasDef {
			issues = append(issues, ValidationIssue{
				Code:     "secret_default",
				Severity: "Error",
				Message:  fmt.Sprintf("Secret env '%s' must never declare a default value in the document.", eName),
			})
		}
		if !opts.SkipEnvCheck {
			if req, ok := spec["required"].(bool); ok && req {
				_, hasProvided := opts.Env[eName]
				if !hasProvided && !hasDef {
					issues = append(issues, ValidationIssue{
						Code:     "missing_required_env",
						Severity: "Error",
						Message:  fmt.Sprintf("Required env parameter '%s' was not provided.", eName),
					})
				}
			}
		}
	}

	for _, rd := range asSlice(flow["deliver"]) {
		dNode := asString(asMap(rd)["node"])
		if _, ok := byID[dNode]; !ok {
			issues = append(issues, ValidationIssue{
				Code:     "unknown_deliver_node",
				Severity: "Error",
				NodeID:   dNode,
				Message:  fmt.Sprintf("Deliver contract references unknown node '%s'.", dNode),
			})
		}
	}

	// Outer graph cycle detection.
	nodesRaw := asSlice(flow["nodes"])
	depsOf := make(map[string]map[string]bool, len(nodesRaw))
	declIndex := make(map[string]int, len(nodesRaw))
	nodeOrder := make([]string, 0, len(nodesRaw))
	for idx, rn := range nodesRaw {
		n := asMap(rn)
		id := asString(n["id"])
		declIndex[id] = idx
		nodeOrder = append(nodeOrder, id)
		depsOf[id] = make(map[string]bool)
		for _, a := range asSlice(n["after"]) {
			depsOf[id][asString(a)] = true
		}
	}
	for _, re := range asSlice(flow["edges"]) {
		e := asMap(re)
		to := asString(e["to"])
		from := asString(e["from"])
		if _, okTo := depsOf[to]; okTo {
			if _, okFrom := byID[from]; okFrom {
				depsOf[to][from] = true
			}
		}
	}

	color := make(map[string]int)
	var visit func(id string) bool
	visit = func(id string) bool {
		color[id] = 1
		for dep := range depsOf[id] {
			if color[dep] == 1 {
				issues = append(issues, ValidationIssue{
					Code:     "cycle",
					Severity: "Error",
					NodeID:   id,
					Message:  fmt.Sprintf("Outer graph cycle detected involving '%s' and '%s'.", id, dep),
				})
				return true
			}
			if color[dep] == 0 && visit(dep) {
				return true
			}
		}
		color[id] = 2
		return false
	}
	for _, id := range nodeOrder {
		if color[id] == 0 {
			visit(id)
		}
	}

	// Demand-driven reachability backwards from targets + outputs + deliver.
	var stack []string
	for _, rt := range asSlice(flow["targets"]) {
		stack = append(stack, asString(rt))
	}
	for _, v := range asMap(flow["outputs"]) {
		stack = append(stack, asString(v))
	}
	for _, rd := range asSlice(flow["deliver"]) {
		stack = append(stack, asString(asMap(rd)["node"]))
	}
	reachable := make(map[string]bool)
	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if reachable[cur] {
			continue
		}
		if _, ok := byID[cur]; !ok {
			continue
		}
		reachable[cur] = true
		for dep := range depsOf[cur] {
			if !reachable[dep] {
				stack = append(stack, dep)
			}
		}
	}

	var pruned []string
	for _, id := range nodeOrder {
		if !reachable[id] {
			pruned = append(pruned, id)
		}
	}

	hasErrorSoFar := false
	for _, iss := range issues {
		if iss.Severity == "" || iss.Severity == "Error" {
			hasErrorSoFar = true
			break
		}
	}
	if !hasErrorSoFar {
		for _, rn := range nodesRaw {
			n := asMap(rn)
			id := asString(n["id"])
			if asString(n["type"]) == "param" && asString(n["name"]) == "input" {
				continue
			}
			if !reachable[id] {
				issues = append(issues, ValidationIssue{
					Code:     "unreachable",
					Severity: "Error",
					NodeID:   id,
					Message:  fmt.Sprintf("No target demands '%s', so it would never run.", id),
				})
			}
		}
	}

	sortedIssues := sortIssues(issues)
	for _, iss := range sortedIssues {
		if iss.Code == "cycle" {
			return ValidationResult{Valid: false, Issues: sortedIssues}, nil
		}
	}

	// Build topological levels.
	inDegree := make(map[string]int)
	dependents := make(map[string][]string)
	for id := range reachable {
		deg := 0
		for d := range depsOf[id] {
			if reachable[d] {
				deg++
				dependents[d] = append(dependents[d], id)
			}
		}
		inDegree[id] = deg
	}

	var frontier []string
	for id := range reachable {
		if inDegree[id] == 0 {
			frontier = append(frontier, id)
		}
	}
	sort.Slice(frontier, func(i, j int) bool { return declIndex[frontier[i]] < declIndex[frontier[j]] })

	var levels [][]string
	var ordered []string
	for len(frontier) > 0 {
		levels = append(levels, frontier)
		ordered = append(ordered, frontier...)
		var next []string
		for _, id := range frontier {
			for _, child := range dependents[id] {
				inDegree[child]--
				if inDegree[child] == 0 {
					next = append(next, child)
				}
			}
		}
		sort.Slice(next, func(i, j int) bool { return declIndex[next[i]] < declIndex[next[j]] })
		frontier = next
	}

	seqByNode := make(map[string]int, len(ordered))
	for idx, id := range ordered {
		seqByNode[id] = idx
	}
	docDigest, err := ComputeDocumentDigest(flow, opts.Subflows, nil)
	if err != nil {
		return ValidationResult{}, err
	}

	valid := true
	for _, iss := range sortedIssues {
		if iss.Severity == "" || iss.Severity == "Error" {
			valid = false
			break
		}
	}

	return ValidationResult{
		Valid:  valid,
		Issues: sortedIssues,
		Plan: &ExecutionPlan{
			DocumentDigest: docDigest,
			OrderedNodeIDs: ordered,
			Levels:         levels,
			SeqByNodeID:    seqByNode,
			PrunedNodeIDs:  pruned,
		},
	}, nil
}

// ValidateFlow is the canonical alias for ValidateAndPlan.
func ValidateFlow(flow map[string]any, opts ValidateOptions) (ValidationResult, error) {
	return ValidateAndPlan(flow, opts)
}

func sortIssues(issues []ValidationIssue) []ValidationIssue {
	type indexed struct {
		issue ValidationIssue
		idx   int
	}
	arr := make([]indexed, len(issues))
	for i, iss := range issues {
		arr[i] = indexed{issue: iss, idx: i}
	}
	sort.Slice(arr, func(i, j int) bool {
		ra, okA := precedenceRank[arr[i].issue.Code]
		if !okA {
			ra = 99
		}
		rb, okB := precedenceRank[arr[j].issue.Code]
		if !okB {
			rb = 99
		}
		if ra != rb {
			return ra < rb
		}
		pa := arr[i].issue.NodeID
		if len(arr[i].issue.Path) > 0 {
			pa = strings.Join(arr[i].issue.Path, ".")
		}
		pb := arr[j].issue.NodeID
		if len(arr[j].issue.Path) > 0 {
			pb = strings.Join(arr[j].issue.Path, ".")
		}
		if c := compareUTF16(pa, pb); c != 0 {
			return c < 0
		}
		return arr[i].idx < arr[j].idx
	})
	out := make([]ValidationIssue, len(arr))
	for i, x := range arr {
		out[i] = x.issue
	}
	return out
}
