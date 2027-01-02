// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

package runrail

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// SuspensionIDPattern matches spec/v1/suspension.schema.json.
const SuspensionIDPattern = `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`

const minSuspensionSecretBytes = 16

var suspensionIDRe = regexp.MustCompile(SuspensionIDPattern)

// HostCallContext is passed to every registered HostExecutor.
type HostCallContext struct {
	Ctx       context.Context
	Node      map[string]any
	Inputs    map[string]any
	Config    map[string]any
	Env       map[string]any
	Placement map[string]any
}

// HostExecResult allows an executor to return structured extras and executor identity alongside Value.
type HostExecResult struct {
	Value    any
	Extras   map[string]any
	Executor map[string]any
}

// CodedError lets a host executor attach a custom failure code.
type CodedError struct {
	Code    string
	Message string
}

func (e *CodedError) Error() string { return e.Message }

// HostExecutor executes a single host node kind.
type HostExecutor func(ctx HostCallContext) (any, error)

// ConsumeSuspensionRequest is passed to RunOptions.ConsumeSuspension.
type ConsumeSuspensionRequest struct {
	SuspensionID     string
	SuspensionDigest string
	FlowID           string
	DocumentDigest   string
	AtNodeID         string
}

// AuthzSubject identifies an authenticated caller or approver.
type AuthzSubject struct {
	Type       string         `json:"type"`
	ID         string         `json:"id"`
	Properties map[string]any `json:"properties,omitempty"`
}

// AuthzDecision is returned by AuthorizeResume / AuthorizeCall hooks.
type AuthzDecision struct {
	Decision      bool   `json:"decision"`
	Channel       string `json:"channel,omitempty"`
	PolicyVersion string `json:"policyVersion,omitempty"`
	DecisionID    string `json:"decisionId,omitempty"`
}

// ResumeSpec supplies a saved Suspension and owner answer to ResumeFlow / RunFlow.
type ResumeSpec struct {
	Suspension map[string]any
	Answer     any
	Subject    *AuthzSubject
}

// RunOptions configures RunFlow / ResumeFlow / ReplayFlow.
type RunOptions struct {
	Catalog                  Catalog
	Registry                 map[string]ExecutorDescriptor
	Executors                map[string]HostExecutor
	Subflows                 map[string]map[string]any
	Env                      map[string]any
	Params                   map[string]any
	StandingGrants           []string
	HumanChannels            []string
	SkipValidation           bool
	SuspensionSecret         []byte
	AllowUnauthenticatedSusp bool
	AllowReusableSusp        bool
	VerifySuspension         func(susp map[string]any) (bool, error)
	ConsumeSuspension        func(req ConsumeSuspensionRequest) (bool, error)
	NewSuspensionID          func() string
	Schedule                 func(node map[string]any) (map[string]any, error)
	AcquireNeeds             func(needs []string) error
	Subject                  *AuthzSubject
	AuthorizeResume          func(req map[string]any) (*AuthzDecision, error)
	AuthorizeCall            func(req map[string]any) (*AuthzDecision, error)
	Resume                   *ResumeSpec
}

// RunResult is the discriminated outcome of RunFlow / ResumeFlow.
type RunResult struct {
	Status     string            `json:"status"` // "Ok", "Partial", "Suspended", "Failed"
	Code       string            `json:"code,omitempty"`
	Message    string            `json:"message,omitempty"`
	Issues     []ValidationIssue `json:"issues,omitempty"`
	Outputs    map[string]any    `json:"outputs,omitempty"`
	Shortfalls []map[string]any  `json:"shortfalls,omitempty"`
	Suspension map[string]any    `json:"suspension,omitempty"`
	Trace      map[string]any    `json:"trace,omitempty"`
}

// ReplayMismatch records a single discrepancy found during offline ReplayFlow.
type ReplayMismatch struct {
	NodeID   string `json:"nodeId"`
	Expected string `json:"expected"`
	Actual   string `json:"actual"`
}

// ReplayResult summarizes offline ReplayFlow verification.
type ReplayResult struct {
	Result              RunResult        `json:"result"`
	DigestMatch         bool             `json:"digestMatch"`
	NoMismatch          bool             `json:"noMismatch"`
	Recomputed          int              `json:"recomputed"`
	Consistent          int              `json:"consistent"`
	Verified            int              `json:"verified"`
	Unverifiable        int              `json:"unverifiable"`
	Mismatched          int              `json:"mismatched"`
	UnverifiableNodeIDs []string         `json:"unverifiableNodeIds"`
	OutputsDigest       string           `json:"outputsDigest"` // "match", "mismatch", "unverifiable"
	Mismatches          []ReplayMismatch `json:"mismatches"`
}

type lockMetrics struct {
	acquisitions  int
	maxConcurrent int
	active        int
	mu            sync.Mutex
}

type resourceLockPool struct {
	mu    sync.Mutex
	locks map[string]*lockMetrics
}

func newResourceLockPool() *resourceLockPool {
	return &resourceLockPool{locks: make(map[string]*lockMetrics)}
}

func (p *resourceLockPool) withLock(name string, fn func() (any, error)) (any, error) {
	if name == "" {
		return fn()
	}
	p.mu.Lock()
	lm, ok := p.locks[name]
	if !ok {
		lm = &lockMetrics{}
		p.locks[name] = lm
	}
	p.mu.Unlock()

	lm.mu.Lock()
	p.mu.Lock()
	lm.acquisitions++
	lm.active++
	if lm.active > lm.maxConcurrent {
		lm.maxConcurrent = lm.active
	}
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		lm.active--
		p.mu.Unlock()
		lm.mu.Unlock()
	}()
	return fn()
}

func (p *resourceLockPool) snapshot() map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make(map[string]any, len(p.locks))
	for k, lm := range p.locks {
		out[k] = map[string]any{
			"acquisitions":  float64(lm.acquisitions),
			"maxConcurrent": float64(lm.maxConcurrent),
		}
	}
	return out
}

type internalRunCtx struct {
	pathPrefix        []int
	enclosingGrant    bool
	parentSecretNames map[string]bool
	lockPool          *resourceLockPool
	collectedSecrets  map[string]bool
	secretMu          *sync.Mutex
}

// RunFlow validates, plans, and executes a Runrail v1 flow.
func RunFlow(flow map[string]any, opts RunOptions) (RunResult, error) {
	if opts.Catalog != nil {
		opts.Registry = MergeCatalogRegistry(opts.Catalog, opts.Registry)
		execs := make(map[string]HostExecutor, len(opts.Catalog)+len(opts.Executors))
		for k, entry := range opts.Catalog {
			if entry.Execute != nil {
				execs[k] = entry.Execute
			}
		}
		for k, fn := range opts.Executors {
			execs[k] = fn
		}
		opts.Executors = execs
	}
	return runFlowInternal(flow, opts, internalRunCtx{
		pathPrefix:        nil,
		enclosingGrant:    false,
		parentSecretNames: map[string]bool{},
		lockPool:          newResourceLockPool(),
		collectedSecrets:  map[string]bool{},
		secretMu:          &sync.Mutex{},
	})
}

// ResumeFlow resumes a suspended flow with an owner answer.
func ResumeFlow(flow map[string]any, suspension map[string]any, answer any, opts RunOptions) (RunResult, error) {
	opts.Resume = &ResumeSpec{Suspension: suspension, Answer: answer, Subject: opts.Subject}
	return RunFlow(flow, opts)
}

func runFlowInternal(flow map[string]any, opts RunOptions, ictx internalRunCtx) (RunResult, error) {
	validation, err := ValidateAndPlan(flow, ValidateOptions{
		Registry:       opts.Registry,
		Subflows:       opts.Subflows,
		Env:            opts.Env,
		StandingGrants: opts.StandingGrants,
		HumanChannels:  opts.HumanChannels,
	})
	if err != nil {
		return RunResult{}, err
	}
	if (!validation.Valid && !opts.SkipValidation) || validation.Plan == nil {
		code := "validation_failed"
		if len(validation.Issues) > 0 {
			code = validation.Issues[0].Code
		}
		var msgs []string
		for _, iss := range validation.Issues {
			msgs = append(msgs, fmt.Sprintf("[%s] %s", iss.Code, iss.Message))
		}
		return RunResult{
			Status:  "Failed",
			Code:    code,
			Message: strings.Join(msgs, "; "),
			Issues:  validation.Issues,
		}, nil
	}

	plan := validation.Plan
	nodeShapes, err := ComputeNodeShapes(flow)
	if err != nil {
		return RunResult{}, err
	}
	nodesRaw := asSlice(flow["nodes"])
	edgesRaw := asSlice(flow["edges"])
	byID := make(map[string]map[string]any, len(nodesRaw))
	for _, rn := range nodesRaw {
		n := asMap(rn)
		byID[asString(n["id"])] = n
	}
	grants := make(map[string]bool, len(opts.StandingGrants))
	for _, g := range opts.StandingGrants {
		grants[g] = true
	}

	levelByNode := make(map[string]int)
	for lIdx, lvl := range plan.Levels {
		for _, nid := range lvl {
			levelByNode[nid] = lIdx
		}
	}

	// R1c-2: Fail-fast configuration check before any executor runs.
	if opts.Resume == nil && len(ictx.pathPrefix) == 0 {
		earliestAwait := -1
		for lIdx, lvl := range plan.Levels {
			for _, id := range lvl {
				if asString(byID[id]["type"]) == "await" {
					earliestAwait = lIdx
					break
				}
			}
			if earliestAwait >= 0 {
				break
			}
		}
		if earliestAwait >= 0 {
			afterAwait := make(map[string]bool)
			for lIdx := earliestAwait + 1; lIdx < len(plan.Levels); lIdx++ {
				for _, id := range plan.Levels[lIdx] {
					afterAwait[id] = true
				}
			}
			if len(afterAwait) > 0 && hasUnsettledGatedHost(flow, afterAwait, opts.Registry, opts.Subflows, grants, nodeShapes, true, ictx.enclosingGrant, map[string]bool{}) {
				if !opts.AllowUnauthenticatedSusp && len(opts.SuspensionSecret) < minSuspensionSecretBytes && opts.VerifySuspension == nil {
					return RunResult{
						Status:  "Failed",
						Code:    "suspension_unauthenticated",
						Message: fmt.Sprintf("Refused start: flow '%s' has an await followed by an ungranted T2/T3 action and requires suspensionSecret (>= %d bytes) or verifySuspension.", asString(flow["id"]), minSuspensionSecretBytes),
					}, nil
				}
				if !opts.AllowReusableSusp && opts.ConsumeSuspension == nil {
					return RunResult{
						Status:  "Failed",
						Code:    "suspension_consume_required",
						Message: fmt.Sprintf("Refused start: flow '%s' has an await followed by an ungranted T2/T3 action and requires consumeSuspension.", asString(flow["id"])),
					}, nil
				}
			}
		}
	}

	var resumedApprover map[string]any
	if opts.Resume != nil {
		susp := opts.Resume.Suspension
		if susp == nil {
			return RunResult{Status: "Failed", Code: "invalid_suspension", Message: "Suspension is nil."}, nil
		}
		if asString(susp["documentDigest"]) != plan.DocumentDigest {
			return RunResult{
				Status:  "Failed",
				Code:    "document_digest_mismatch",
				Message: fmt.Sprintf("Refused resume: FlowDefinition changed since suspension (expected %s, got %s).", asString(susp["documentDigest"]), plan.DocumentDigest),
			}, nil
		}
		suspID, okSID := susp["suspensionId"].(string)
		atNodeID, okAt := susp["atNodeId"].(string)
		atNode := byID[atNodeID]
		expectedAwaiting := "approval"
		if atNode != nil && asString(atNode["awaiting"]) != "" {
			expectedAwaiting = asString(atNode["awaiting"])
		}
		resumeAtInt, okRA := isIntNumber(susp["resumeAt"])
		_, okPins := susp["pins"].(map[string]any)
		_, okCtx := susp["context"].(map[string]any)
		priorEvsRaw, okPE := susp["priorEvents"].([]any)
		priorValid := okPE
		if okPE {
			for _, re := range priorEvsRaw {
				em, ok := re.(map[string]any)
				if !ok {
					priorValid = false
					break
				}
				if _, okP := em["path"].([]any); !okP {
					priorValid = false
					break
				}
				if _, okN := em["nodeId"].(string); !okN {
					priorValid = false
					break
				}
				om, okO := em["outcome"].(map[string]any)
				if !okO || asString(om["kind"]) == "" {
					priorValid = false
					break
				}
			}
		}
		reasonVal, hasReason := susp["reason"]
		reasonOK := !hasReason || reasonVal == "await"
		gatesVal, hasGates := susp["gates"]
		gatesOK := !hasGates || gatesVal == nil
		if hasGates && gatesVal != nil {
			_, gatesOK = gatesVal.([]any)
		}
		_, okSuspAt := susp["suspendedAt"].(string)

		if !okSID || !suspensionIDRe.MatchString(suspID) ||
			asString(susp["flowId"]) != asString(flow["id"]) ||
			!okAt || atNode == nil || asString(atNode["type"]) != "await" ||
			!okRA || plan.SeqByNodeID[atNodeID] != resumeAtInt ||
			asString(susp["awaiting"]) != expectedAwaiting ||
			asString(susp["schemaId"]) != asString(atNode["schemaId"]) ||
			!okSuspAt || !okPins || !okCtx || !reasonOK || !gatesOK || !priorValid {
			return RunResult{Status: "Failed", Code: "invalid_suspension", Message: "Refused resume: Suspension is malformed."}, nil
		}

		atLevel := levelByNode[atNodeID]
		settledBefore := map[string]bool{atNodeID: true}
		for _, re := range priorEvsRaw {
			em := asMap(re)
			if len(asSlice(em["path"])) != 1 {
				continue
			}
			nid := asString(em["nodeId"])
			evLvl, okLvl := levelByNode[nid]
			if okLvl && (evLvl < atLevel || (evLvl == atLevel && asString(byID[nid]["type"]) != "await" && nid != atNodeID)) {
				settledBefore[nid] = true
			}
		}
		unsettled := make(map[string]bool)
		for _, id := range plan.OrderedNodeIDs {
			if !settledBefore[id] {
				unsettled[id] = true
			}
		}
		for lIdx := atLevel; lIdx < len(plan.Levels); lIdx++ {
			for _, id := range plan.Levels[lIdx] {
				if id != atNodeID {
					unsettled[id] = true
				}
			}
		}
		hasGatedUnsettled := hasUnsettledGatedHost(flow, unsettled, opts.Registry, opts.Subflows, grants, nodeShapes, len(ictx.pathPrefix) == 0, ictx.enclosingGrant, map[string]bool{})
		if !opts.AllowUnauthenticatedSusp && len(opts.SuspensionSecret) == 0 && opts.VerifySuspension == nil && hasGatedUnsettled {
			return RunResult{Status: "Failed", Code: "suspension_unauthenticated", Message: "Refused resume: unsettled T2/T3 gated action requires suspensionSecret or verifySuspension."}, nil
		}
		if !opts.AllowReusableSusp && opts.ConsumeSuspension == nil && hasGatedUnsettled {
			return RunResult{Status: "Failed", Code: "suspension_consume_required", Message: "Refused resume: unsettled T2/T3 gated action requires consumeSuspension."}, nil
		}

		for _, re := range priorEvsRaw {
			em := asMap(re)
			if len(asSlice(em["path"])) != 1 {
				continue
			}
			nid := asString(em["nodeId"])
			evLvl, okLvl := levelByNode[nid]
			evSeq := plan.SeqByNodeID[nid]
			if !okLvl || evLvl > atLevel || (evLvl == atLevel && asString(byID[nid]["type"]) == "await" && nid != atNodeID && evSeq > resumeAtInt) {
				return RunResult{Status: "Failed", Code: "suspension_tampered", Message: "Refused resume: priorEvents contains out-of-order node."}, nil
			}
		}
		for pinID := range asMap(susp["pins"]) {
			pLvl, okLvl := levelByNode[pinID]
			if !okLvl || pLvl > atLevel || pinID == atNodeID {
				return RunResult{Status: "Failed", Code: "suspension_tampered", Message: "Refused resume: pins contains out-of-order node."}, nil
			}
		}

		expectedDigest, err := ComputeSuspensionDigest(susp)
		if err != nil {
			return RunResult{}, err
		}
		if asString(susp["suspensionDigest"]) != expectedDigest {
			return RunResult{Status: "Failed", Code: "suspension_tampered", Message: "Refused resume: suspensionDigest mismatch."}, nil
		}
		if len(opts.SuspensionSecret) > 0 {
			sig := asMap(susp["signature"])
			if len(opts.SuspensionSecret) < minSuspensionSecretBytes || asString(sig["alg"]) != "hmac-sha256" || !VerifySuspensionHMAC(expectedDigest, asString(sig["value"]), opts.SuspensionSecret) {
				return RunResult{Status: "Failed", Code: "suspension_tampered", Message: "Refused resume: invalid or weak HMAC signature."}, nil
			}
		}
		if opts.VerifySuspension != nil {
			ok, err := opts.VerifySuspension(susp)
			if err != nil || !ok {
				return RunResult{Status: "Failed", Code: "suspension_tampered", Message: "Refused resume: verifySuspension rejected Suspension."}, nil
			}
		}
		if opts.AuthorizeResume != nil {
			subj := opts.Resume.Subject
			if subj == nil {
				subj = opts.Subject
			}
			if subj == nil {
				return RunResult{Status: "Failed", Code: "missing_authz_subject", Message: "Refused resume: authorizeResume requires subject."}, nil
			}
			authz, err := opts.AuthorizeResume(map[string]any{
				"subject": map[string]any{"type": subj.Type, "id": subj.ID},
				"action":  map[string]any{"name": "runrail.resume"},
				"resource": map[string]any{
					"type": "runrail.node",
					"id":   atNodeID,
					"properties": map[string]any{
						"flowId":         asString(flow["id"]),
						"documentDigest": plan.DocumentDigest,
						"kind":           "await",
						"shape":          nodeShapes[atNodeID],
					},
				},
				"context": map[string]any{"channel": asString(susp["awaiting"])},
			})
			if err != nil || authz == nil || !authz.Decision {
				return RunResult{Status: "Failed", Code: "resume_not_authorized", Message: "Refused resume: authorizeResume denied."}, nil
			}
			if authz.Channel != "" && authz.Channel != asString(susp["awaiting"]) {
				return RunResult{Status: "Failed", Code: "resume_channel_mismatch", Message: "Refused resume: channel mismatch."}, nil
			}
			ch := asString(susp["awaiting"])
			if authz.Channel != "" {
				ch = authz.Channel
			}
			resumedApprover = map[string]any{
				"subject": map[string]any{"type": subj.Type, "id": subj.ID},
				"channel": ch,
			}
			if authz.PolicyVersion != "" {
				resumedApprover["policyVersion"] = authz.PolicyVersion
			}
			if authz.DecisionID != "" {
				resumedApprover["decisionId"] = authz.DecisionID
			}
		}

		// RFC F: Approval@1 validation.
		feedsOwner := false
		for _, re := range edgesRaw {
			e := asMap(re)
			if asString(e["from"]) != atNodeID {
				continue
			}
			tgt := byID[asString(e["to"])]
			if tgt != nil && asString(tgt["type"]) == "host" && ownerPortsForHost(tgt, opts.Registry)[asString(e["toPort"])] {
				feedsOwner = true
				break
			}
		}
		if (asString(susp["schemaId"]) == "Approval@1" || feedsOwner) && !isValidApprovalAnswer(opts.Resume.Answer) {
			return RunResult{Status: "Failed", Code: "invalid_owner_answer", Message: "Approval@1 answer must be an object with boolean 'approved'."}, nil
		}
	}

	// Collect env & secret names/values.
	resolvedEnv := make(map[string]any, len(opts.Env))
	for k, v := range opts.Env {
		resolvedEnv[k] = v
	}
	secretNames := make(map[string]bool, len(ictx.parentSecretNames))
	for k := range ictx.parentSecretNames {
		secretNames[k] = true
	}
	addSecretVal := func(v any) {
		if s, ok := v.(string); ok && s != "" {
			ictx.secretMu.Lock()
			ictx.collectedSecrets[s] = true
			ictx.secretMu.Unlock()
		}
	}
	for name := range ictx.parentSecretNames {
		if pv, ok := opts.Params[name]; ok {
			addSecretVal(pv)
		} else if ev, ok := resolvedEnv[name]; ok {
			addSecretVal(ev)
		}
	}
	for _, re := range asSlice(flow["env"]) {
		spec := asMap(re)
		name := asString(spec["name"])
		if _, has := resolvedEnv[name]; !has {
			if def, hasDef := spec["default"]; hasDef {
				resolvedEnv[name] = def
			}
		}
		if asString(spec["type"]) == "Secret" {
			secretNames[name] = true
			addSecretVal(resolvedEnv[name])
			addSecretVal(opts.Params[name])
		}
	}
	for _, rn := range nodesRaw {
		n := asMap(rn)
		if asString(n["type"]) == "param" && asString(n["schemaId"]) == "Secret@1" {
			name := asString(n["name"])
			secretNames[name] = true
			if pv, ok := opts.Params[name]; ok {
				addSecretVal(pv)
			} else {
				addSecretVal(resolvedEnv[name])
			}
		}
	}
	nonSecretEnv := make(map[string]any)
	for k, v := range resolvedEnv {
		if !secretNames[k] {
			nonSecretEnv[k] = v
		}
	}

	var stateMu sync.Mutex
	outcomes := make(map[string]map[string]any)
	values := make(map[string]any)
	var events []map[string]any
	resumedNodes := make(map[string]bool)

	if opts.Resume != nil {
		susp := opts.Resume.Suspension
		atNodeID := asString(susp["atNodeId"])
		resumeAtInt, _ := isIntNumber(susp["resumeAt"])
		priorByNode := make(map[string]map[string]any)
		for _, re := range asSlice(susp["priorEvents"]) {
			em := asMap(re)
			om := asMap(em["outcome"])
			if asString(em["nodeId"]) == atNodeID && asString(om["kind"]) == "Skipped" && asString(om["reason"]) == "Awaiting" {
				continue
			}
			events = append(events, em)
			outcomes[asString(em["nodeId"])] = om
			if len(asSlice(em["path"])) == 1 {
				priorByNode[asString(em["nodeId"])] = em
			}
			resumedNodes[asString(em["nodeId"])] = true
		}
		for k, v := range asMap(susp["pins"]) {
			pn := byID[k]
			if pn != nil && asString(pn["type"]) == "param" && secretNames[asString(pn["name"])] {
				pName := asString(pn["name"])
				liveVal, hasLive := opts.Params[pName]
				if !hasLive {
					liveVal, hasLive = resolvedEnv[pName]
				}
				if hasLive {
					priorEv := priorByNode[k]
					if priorEv != nil {
						om := asMap(priorEv["outcome"])
						if asString(om["kind"]) == "Produced" {
							ld, _ := SHA256ValueDigest(liveVal)
							if ld != asString(om["digest"]) {
								return RunResult{Status: "Failed", Code: "secret_rebind_mismatch", Message: "Live secret digest mismatch on resume."}, nil
							}
						}
					}
					values[k] = liveVal
				} else {
					values[k] = v
				}
			} else {
				values[k] = v
			}
			resumedNodes[k] = true
		}

		if opts.ConsumeSuspension != nil {
			consumed, err := opts.ConsumeSuspension(ConsumeSuspensionRequest{
				SuspensionID:     asString(susp["suspensionId"]),
				SuspensionDigest: asString(susp["suspensionDigest"]),
				FlowID:           asString(susp["flowId"]),
				DocumentDigest:   asString(susp["documentDigest"]),
				AtNodeID:         atNodeID,
			})
			if err != nil {
				return RunResult{Status: "Failed", Code: "suspension_consume_failed", Message: err.Error()}, nil
			}
			if !consumed {
				return RunResult{Status: "Failed", Code: "suspension_already_used", Message: "Suspension has already been consumed."}, nil
			}
		}

		ansDig, _ := SHA256ValueDigest(opts.Resume.Answer)
		ansOut := map[string]any{"kind": "Produced", "value": opts.Resume.Answer, "digest": ansDig}
		outcomes[atNodeID] = ansOut
		values[atNodeID] = opts.Resume.Answer
		ansEv := map[string]any{
			"path":         appendPath(ictx.pathPrefix, resumeAtInt),
			"nodeId":       atNodeID,
			"kind":         "await",
			"suspensionId": asString(susp["suspensionId"]),
			"outcome":      ansOut,
		}
		if resumedApprover != nil {
			ansEv["approver"] = resumedApprover
		}
		events = append(events, ansEv)
		resumedNodes[atNodeID] = true
	}

	if opts.AcquireNeeds != nil {
		needSet := make(map[string]bool)
		for _, id := range plan.OrderedNodeIDs {
			n := byID[id]
			if asString(n["type"]) == "host" {
				for _, nd := range asSlice(n["needs"]) {
					needSet[asString(nd)] = true
				}
			}
		}
		if len(needSet) > 0 {
			needs := make([]string, 0, len(needSet))
			for nd := range needSet {
				needs = append(needs, nd)
			}
			if err := opts.AcquireNeeds(needs); err != nil {
				return RunResult{Status: "Failed", Code: "acquire_needs_failed", Message: err.Error()}, nil
			}
		}
	}

	incomingEdges := make(map[string][]map[string]any)
	for _, re := range edgesRaw {
		e := asMap(re)
		to := asString(e["to"])
		incomingEdges[to] = append(incomingEdges[to], e)
	}

	// Execute DAG level by level.
	for _, level := range plan.Levels {
		type awaitHit struct {
			node  map[string]any
			seq   int
			bound map[string]any
		}
		var levelMu sync.Mutex
		var awaitHits []awaitHit
		var fatalCode, fatalMsg string

		var wg sync.WaitGroup
		for _, nodeID := range level {
			if resumedNodes[nodeID] {
				continue
			}
			wg.Add(1)
			go func(nid string) {
				defer wg.Done()
				node := byID[nid]
				seq := plan.SeqByNodeID[nid]
				nodePath := appendPath(ictx.pathPrefix, seq)
				nType := asString(node["type"])
				nodeKind := nType
				if nType == "host" {
					nodeKind = asString(node["kind"])
				}

				edges := incomingEdges[nid]
				var desc *ExecutorDescriptor
				portSpecByName := make(map[string]PortSpec)
				if nType == "host" && opts.Registry != nil {
					if d, ok := opts.Registry[nodeKind]; ok {
						dCopy := d
						desc = &dCopy
						for _, p := range d.Inputs {
							portSpecByName[p.Name] = p
						}
					}
				}
				hasCoveringGrant := ictx.enclosingGrant || (len(ictx.pathPrefix) == 0 && nodeShapes[nid] != "" && grants[nodeShapes[nid]])

				bound := make(map[string]any)
				var boundNames []any
				upOutcomeMap := make(map[string]any)
				skipDueToUpstream := ""
				ownerUpstreamSkip := ""
				ownerPorts := map[string]bool{}
				if nType == "host" {
					ownerPorts = ownerPortsForHost(node, opts.Registry)
				}
				ownerFromAwait := make(map[string]bool)

				stateMu.Lock()
				for _, e := range edges {
					from := asString(e["from"])
					toPort := asString(e["toPort"])
					up := outcomes[from]
					srcNode := byID[from]
					if up == nil {
						upOutcomeMap[toPort] = "Missing"
					} else {
						upOutcomeMap[toPort] = asString(up["kind"])
					}
					pSpec, hasPSpec := portSpecByName[toPort]
					required := !hasPSpec || !pSpec.Optional
					isOwnerPort := ownerPorts[toPort]

					if isOwnerPort && srcNode != nil && asString(srcNode["type"]) == "await" {
						awVal, hasAw := srcNode["awaiting"]
						if isAllowedHumanChannel(asString(awVal), hasAw && awVal != nil, opts.HumanChannels) {
							ownerFromAwait[toPort] = true
						}
					}

					if up == nil {
						if isOwnerPort && ownerUpstreamSkip == "" {
							ownerUpstreamSkip = "UnboundRequiredPort"
						}
						if required && !isOwnerPort && skipDueToUpstream == "" {
							skipDueToUpstream = "UnboundRequiredPort"
						}
					} else {
						switch asString(up["kind"]) {
						case "Produced":
							if val, ok := values[from]; ok {
								bound[toPort] = val
							} else {
								bound[toPort] = up["value"]
							}
							boundNames = append(boundNames, toPort)
						case "Failed":
							if isOwnerPort {
								ownerUpstreamSkip = "UpstreamFailed"
							}
							if required && !isOwnerPort {
								skipDueToUpstream = "UpstreamFailed"
							}
						case "Skipped":
							if isOwnerPort && ownerUpstreamSkip == "" {
								ownerUpstreamSkip = "UpstreamSkipped"
							}
							if required && !isOwnerPort && skipDueToUpstream == "" {
								skipDueToUpstream = "UpstreamSkipped"
							}
						}
					}
				}
				stateMu.Unlock()

				recordEv := func(outcome map[string]any, val any, hasVal bool, extraFields map[string]any) {
					stateMu.Lock()
					outcomes[nid] = outcome
					if hasVal {
						values[nid] = val
					}
					ev := map[string]any{
						"path":    nodePath,
						"nodeId":  nid,
						"kind":    nodeKind,
						"outcome": outcome,
					}
					for k, v := range extraFields {
						ev[k] = v
					}
					events = append(events, ev)
					stateMu.Unlock()
				}

				setFatal := func(code, msg string) {
					levelMu.Lock()
					if fatalCode == "" {
						fatalCode = code
						fatalMsg = msg
					}
					levelMu.Unlock()
				}

				// T2/T3 owner denial & affirmative approval check.
				if nType == "host" {
					var dTrust TrustTier
					if desc != nil {
						dTrust = desc.Trust
					}
					effTrust := EffectiveHostTrust(dTrust, TrustTier(asString(node["trust"])))
					hasAffirmative := false
					for pName := range ownerPorts {
						ans, hasAns := bound[pName]
						if hasAns && isValidApprovalAnswer(ans) {
							if approved, _ := asMap(ans)["approved"].(bool); !approved {
								recordEv(map[string]any{"kind": "Skipped", "reason": "OwnerDenied"}, nil, false, nil)
								return
							} else if ownerFromAwait[pName] {
								hasAffirmative = true
							}
						}
					}
					if (effTrust == TrustT2 || effTrust == TrustT3) && !hasCoveringGrant && !hasAffirmative {
						r := ownerUpstreamSkip
						if r == "" {
							r = "UnboundRequiredPort"
						}
						recordEv(map[string]any{"kind": "Skipped", "reason": r}, nil, false, nil)
						return
					}
				}

				// Ready predicate check.
				if readyExpr, hasReady := node["ready"]; hasReady && readyExpr != nil {
					gateData := make(map[string]any, len(bound)+1)
					for k, v := range bound {
						gateData[k] = v
					}
					gateData["$"] = map[string]any{"bound": boundNames, "outcome": upOutcomeMap}
					ok, err := EvalPredicate(readyExpr, gateData)
					if err != nil {
						recordEv(map[string]any{"kind": "Failed", "code": "invalid_expression", "message": err.Error()}, nil, false, nil)
						if onErr := asString(node["onError"]); onErr == "" || onErr == "Fail" {
							setFatal("invalid_expression", err.Error())
						}
						return
					}
					if !ok {
						recordEv(map[string]any{"kind": "Skipped", "reason": "PredicateFalse"}, nil, false, nil)
						return
					}
					skipDueToUpstream = ""
				} else {
					if skipDueToUpstream == "" && desc != nil {
						for _, pSpec := range desc.Inputs {
							if !pSpec.Optional && !pSpec.OwnerAnswer {
								if _, ok := bound[pSpec.Name]; !ok {
									skipDueToUpstream = "UnboundRequiredPort"
									break
								}
							}
						}
					}
					if skipDueToUpstream != "" {
						recordEv(map[string]any{"kind": "Skipped", "reason": skipDueToUpstream}, nil, false, nil)
						return
					}
				}

				switch nType {
				case "param":
					pName := asString(node["name"])
					val, ok := opts.Params[pName]
					if !ok {
						val, ok = resolvedEnv[pName]
					}
					if !ok {
						recordEv(map[string]any{"kind": "Skipped", "reason": "UnboundParam"}, nil, false, nil)
						return
					}
					dig, _ := SHA256ValueDigest(val)
					recordEv(map[string]any{"kind": "Produced", "value": val, "digest": dig}, val, true, nil)

				case "expr":
					val, err := EvalJSONLogic(node["expr"], bound)
					if err != nil {
						recordEv(map[string]any{"kind": "Failed", "code": "invalid_expression", "message": err.Error()}, nil, false, nil)
						setFatal("invalid_expression", err.Error())
						return
					}
					dig, _ := SHA256ValueDigest(val)
					recordEv(map[string]any{"kind": "Produced", "value": val, "digest": dig}, val, true, nil)

				case "await":
					aw := asString(node["awaiting"])
					if aw == "" {
						aw = "approval"
					}
					recordEv(map[string]any{
						"kind":   "Skipped",
						"reason": "Awaiting",
						"detail": fmt.Sprintf("Waiting for %s on '%s'", aw, nid),
					}, nil, false, nil)
					levelMu.Lock()
					awaitHits = append(awaitHits, awaitHit{node: node, seq: seq, bound: bound})
					levelMu.Unlock()

				case "forEach":
					overPort := asString(node["over"])
					if overPort == "" {
						overPort = "items"
					}
					rawItems, okArr := bound[overPort].([]any)
					if !okArr {
						msg := fmt.Sprintf("ForEach '%s' expected array on port '%s'.", nid, overPort)
						recordEv(map[string]any{"kind": "Failed", "code": "foreach_not_array", "message": msg}, nil, false, nil)
						setFatal("foreach_not_array", msg)
						return
					}
					limit := len(rawItems)
					if lim, ok := isIntNumber(node["limit"]); ok {
						if lim < 0 {
							lim = 0
						}
						if lim < limit {
							limit = lim
						}
					}
					collectMode := asString(node["collect"])
					if collectMode == "" {
						collectMode = "List"
					}
					itemName := asString(node["itemName"])
					if itemName == "" {
						itemName = "item"
					}
					indexName := asString(node["indexName"])
					if indexName == "" {
						indexName = "index"
					}
					bodyMap := asMap(node["body"])
					bodyTargets := asSlice(bodyMap["targets"])
					primaryTarget := ""
					if len(bodyTargets) > 0 {
						primaryTarget = asString(bodyTargets[0])
					}

					carried := make(map[string]any)
					for _, rc := range asSlice(node["carry"]) {
						c := asString(rc)
						if v, ok := bound[c]; ok {
							carried[c] = v
						}
					}
					var keyedResults []any
					var listResults []any
					producedCount := 0

					for idx, item := range rawItems {
						itemKey := any(fmt.Sprintf("%d", idx))
						if keyBy, hasKB := node["keyBy"]; hasKB && keyBy != nil {
							if kv, err := EvalJSONLogic(keyBy, map[string]any{itemName: item, indexName: float64(idx)}); err == nil && kv != nil {
								itemKey = toString(kv)
							} else {
								itemKey = nil
							}
						}
						itemCarried := make(map[string]any)
						if im, ok := item.(map[string]any); ok {
							for _, rc := range asSlice(node["carry"]) {
								c := asString(rc)
								if v, exists := im[c]; exists {
									itemCarried[c] = v
								}
							}
						}
						if idx >= limit {
							keyedResults = append(keyedResults, map[string]any{
								"key":     itemKey,
								"index":   float64(idx),
								"status":  "dropped",
								"why":     fmt.Sprintf("limited to %d", limit),
								"carried": itemCarried,
							})
							continue
						}

						bodyFlow := map[string]any{
							"id":      asString(flow["id"]) + "." + nid,
							"version": flow["version"],
							"nodes":   bodyMap["nodes"],
							"edges":   bodyMap["edges"],
							"targets": bodyMap["targets"],
						}
						bodyParams := make(map[string]any)
						for k, v := range opts.Params {
							bodyParams[k] = v
						}
						for k, v := range carried {
							bodyParams[k] = v
						}
						bodyParams[itemName] = item
						bodyParams[indexName] = float64(idx)
						for _, rs := range asSlice(node["scope"]) {
							sc := asString(rs)
							if v, ok := bound[sc]; ok {
								bodyParams[sc] = v
							}
						}
						subOpts := opts
						subOpts.Params = bodyParams
						subOpts.Resume = nil
						subOpts.SkipValidation = true
						subPrefix := append(append([]int{}, ictx.pathPrefix...), seq, idx)
						subRes, _ := runFlowInternal(bodyFlow, subOpts, internalRunCtx{
							pathPrefix:        subPrefix,
							enclosingGrant:    hasCoveringGrant,
							parentSecretNames: secretNames,
							lockPool:          ictx.lockPool,
							collectedSecrets:  ictx.collectedSecrets,
							secretMu:          ictx.secretMu,
						})

						itemFailedReason := ""
						if subRes.Status == "Ok" || subRes.Status == "Partial" {
							subEvs := asSlice(subRes.Trace["events"])
							stateMu.Lock()
							for _, se := range subEvs {
								events = append(events, asMap(se))
							}
							stateMu.Unlock()
							var targetEv map[string]any
							for _, se := range subEvs {
								sm := asMap(se)
								if asString(sm["nodeId"]) == primaryTarget && len(asSlice(sm["path"])) == len(ictx.pathPrefix)+3 {
									targetEv = sm
									break
								}
							}
							tOut := asMap(targetEv["outcome"])
							switch asString(tOut["kind"]) {
							case "Failed":
								itemFailedReason = asString(tOut["message"])
								keyedResults = append(keyedResults, map[string]any{"key": itemKey, "index": float64(idx), "status": "failed", "why": itemFailedReason, "carried": itemCarried})
							case "Skipped":
								keyedResults = append(keyedResults, map[string]any{"key": itemKey, "index": float64(idx), "status": "skipped", "why": asString(tOut["reason"]), "carried": itemCarried})
							default:
								producedCount++
								val := subRes.Outputs[primaryTarget]
								keyedResults = append(keyedResults, map[string]any{"key": itemKey, "index": float64(idx), "status": "produced", "value": val, "carried": itemCarried})
								listResults = append(listResults, val)
								for _, rc := range asSlice(node["carry"]) {
									c := asString(rc)
									if cv, ok := subRes.Outputs[c]; ok {
										carried[c] = cv
									} else if vm, ok := val.(map[string]any); ok {
										if cv, exists := vm[c]; exists {
											carried[c] = cv
										}
									}
								}
							}
						} else {
							itemFailedReason = subRes.Message
							if subRes.Status == "Suspended" {
								itemFailedReason = "suspended"
							}
							keyedResults = append(keyedResults, map[string]any{"key": itemKey, "index": float64(idx), "status": "failed", "why": itemFailedReason, "carried": itemCarried})
						}

						if itemFailedReason != "" && asString(node["onItemError"]) == "Fail" {
							msg := fmt.Sprintf("ForEach '%s' aborted at item %v: %s", nid, itemKey, itemFailedReason)
							recordEv(map[string]any{"kind": "Failed", "code": "foreach_item_failed", "message": msg}, nil, false, nil)
							if onErr := asString(node["onError"]); onErr == "" || onErr == "Fail" {
								setFatal("foreach_item_failed", msg)
							}
							return
						}
					}

					var outVal any
					switch collectMode {
					case "Keyed":
						if keyedResults == nil {
							keyedResults = []any{}
						}
						outVal = keyedResults
					case "Count":
						outVal = float64(producedCount)
					case "First":
						if len(listResults) > 0 {
							outVal = listResults[0]
						}
					case "None":
						outVal = nil
					default:
						if listResults == nil {
							listResults = []any{}
						}
						outVal = listResults
					}
					dig, _ := SHA256ValueDigest(outVal)
					recordEv(map[string]any{"kind": "Produced", "value": outVal, "digest": dig}, outVal, true, nil)

				case "repeat":
					seedPort := asString(node["seed"])
					if seedPort == "" {
						seedPort = "seed"
					}
					stateName := asString(node["stateName"])
					if stateName == "" {
						stateName = "state"
					}
					indexName := asString(node["indexName"])
					if indexName == "" {
						indexName = "turn"
					}
					maxTurns := 10
					if mt, ok := isIntNumber(node["maxTurns"]); ok && mt > 0 {
						maxTurns = mt
					}
					state := bound[seedPort]
					bodyMap := asMap(node["body"])
					bodyTargets := asSlice(bodyMap["targets"])
					primaryTarget := ""
					if len(bodyTargets) > 0 {
						primaryTarget = asString(bodyTargets[0])
					}
					carriedOn := false
					for turn := 0; turn < maxTurns; turn++ {
						bodyFlow := map[string]any{
							"id":      asString(flow["id"]) + "." + nid,
							"version": flow["version"],
							"nodes":   bodyMap["nodes"],
							"edges":   bodyMap["edges"],
							"targets": bodyMap["targets"],
						}
						bodyParams := make(map[string]any)
						for k, v := range opts.Params {
							bodyParams[k] = v
						}
						bodyParams[stateName] = state
						bodyParams[indexName] = float64(turn)
						for _, rs := range asSlice(node["scope"]) {
							sc := asString(rs)
							if v, ok := bound[sc]; ok {
								bodyParams[sc] = v
							}
						}
						subOpts := opts
						subOpts.Params = bodyParams
						subOpts.Resume = nil
						subOpts.SkipValidation = true
						subPrefix := append(append([]int{}, ictx.pathPrefix...), seq, turn)
						subRes, _ := runFlowInternal(bodyFlow, subOpts, internalRunCtx{
							pathPrefix:        subPrefix,
							enclosingGrant:    hasCoveringGrant,
							parentSecretNames: secretNames,
							lockPool:          ictx.lockPool,
							collectedSecrets:  ictx.collectedSecrets,
							secretMu:          ictx.secretMu,
						})
						if subRes.Status == "Failed" {
							recordEv(map[string]any{"kind": "Failed", "code": subRes.Code, "message": subRes.Message}, nil, false, nil)
							setFatal(subRes.Code, subRes.Message)
							return
						}
						if subRes.Status == "Ok" || subRes.Status == "Partial" {
							stateMu.Lock()
							for _, se := range asSlice(subRes.Trace["events"]) {
								events = append(events, asMap(se))
							}
							stateMu.Unlock()
							if v, ok := subRes.Outputs[primaryTarget]; ok {
								state = v
							}
						}
						predData := make(map[string]any, len(bound)+4)
						for k, v := range bound {
							predData[k] = v
						}
						predData["state"] = state
						predData["turn"] = float64(turn)
						predData[stateName] = state
						predData[indexName] = float64(turn)
						ok, err := EvalPredicate(node["whileTrue"], predData)
						if err != nil {
							recordEv(map[string]any{"kind": "Failed", "code": "invalid_expression", "message": err.Error()}, nil, false, nil)
							setFatal("invalid_expression", err.Error())
							return
						}
						carriedOn = ok
						if !carriedOn {
							break
						}
					}
					if carriedOn && (asString(node["onExhausted"]) == "" || asString(node["onExhausted"]) == "Fail") {
						msg := fmt.Sprintf("Repeat '%s' reached maxTurns=%d with whileTrue still true.", nid, maxTurns)
						recordEv(map[string]any{"kind": "Failed", "code": "repeat_exhausted", "message": msg}, nil, false, nil)
						setFatal("repeat_exhausted", msg)
						return
					}
					dig, _ := SHA256ValueDigest(state)
					recordEv(map[string]any{"kind": "Produced", "value": state, "digest": dig}, state, true, nil)

				case "call":
					fName := asString(node["flow"])
					subflow := opts.Subflows[fName]
					if subflow == nil {
						msg := fmt.Sprintf("Subflow '%s' not provided.", fName)
						recordEv(map[string]any{"kind": "Failed", "code": "unknown_subflow", "message": msg}, nil, false, nil)
						setFatal("unknown_subflow", msg)
						return
					}
					hasValidPin := false
					if pin := asString(node["pin"]); strings.HasPrefix(pin, "content:") {
						if actual, err := ComputeDocumentDigest(subflow, opts.Subflows, nil); err == nil && actual == strings.TrimPrefix(pin, "content:") {
							hasValidPin = true
						}
					}
					subParams := make(map[string]any)
					for k, v := range opts.Params {
						subParams[k] = v
					}
					for k, v := range bound {
						subParams[k] = v
					}
					subOpts := opts
					subOpts.Params = subParams
					subOpts.Resume = nil
					subOpts.SkipValidation = true
					subPrefix := append(append([]int{}, ictx.pathPrefix...), seq)
					subRes, _ := runFlowInternal(subflow, subOpts, internalRunCtx{
						pathPrefix:        subPrefix,
						enclosingGrant:    hasCoveringGrant && hasValidPin,
						parentSecretNames: secretNames,
						lockPool:          ictx.lockPool,
						collectedSecrets:  ictx.collectedSecrets,
						secretMu:          ictx.secretMu,
					})
					if subRes.Status == "Ok" || subRes.Status == "Partial" {
						stateMu.Lock()
						for _, se := range asSlice(subRes.Trace["events"]) {
							events = append(events, asMap(se))
						}
						stateMu.Unlock()
						var val any
						if outName := asString(node["output"]); outName != "" {
							val = subRes.Outputs[outName]
						} else if len(asMap(subflow["outputs"])) > 0 {
							val = subRes.Outputs
						} else if ts := asSlice(subflow["targets"]); len(ts) > 0 {
							val = subRes.Outputs[asString(ts[0])]
						}
						dig, _ := SHA256ValueDigest(val)
						recordEv(map[string]any{"kind": "Produced", "value": val, "digest": dig}, val, true, nil)
						return
					}
					code := subRes.Code
					msg := subRes.Message
					if subRes.Status == "Suspended" {
						code = "subflow_suspended"
						msg = "Subflow suspended"
					}
					recordEv(map[string]any{"kind": "Failed", "code": code, "message": msg}, nil, false, nil)
					setFatal(code, msg)

				case "host":
					var dTrust TrustTier
					if desc != nil {
						dTrust = desc.Trust
					}
					effTrust := EffectiveHostTrust(dTrust, TrustTier(asString(node["trust"])))
					var authzExtras map[string]any
					if opts.AuthorizeCall != nil && effTrust != TrustT0 {
						if opts.Subject == nil {
							recordEv(map[string]any{"kind": "Failed", "code": "policy_denied", "message": "authorizeCall requires subject."}, nil, false, nil)
							if onErr := asString(node["onError"]); onErr == "" || onErr == "Fail" {
								setFatal("policy_denied", "authorizeCall requires subject.")
							}
							return
						}
						authz, err := opts.AuthorizeCall(map[string]any{
							"subject": map[string]any{"type": opts.Subject.Type, "id": opts.Subject.ID},
							"action":  map[string]any{"name": "runrail.call"},
							"resource": map[string]any{
								"type": "runrail.node",
								"id":   nid,
								"properties": map[string]any{
									"flowId":         asString(flow["id"]),
									"documentDigest": plan.DocumentDigest,
									"kind":           nodeKind,
									"shape":          nodeShapes[nid],
									"effectiveTrust": string(effTrust),
								},
							},
						})
						if err != nil || authz == nil || !authz.Decision {
							recordEv(map[string]any{"kind": "Failed", "code": "policy_denied", "message": "Policy denied call."}, nil, false, nil)
							if onErr := asString(node["onError"]); onErr == "" || onErr == "Fail" {
								setFatal("policy_denied", "Policy denied call.")
							}
							return
						}
						if authz.PolicyVersion != "" || authz.DecisionID != "" {
							authzExtras = map[string]any{}
							if authz.PolicyVersion != "" {
								authzExtras["policyVersion"] = authz.PolicyVersion
							}
							if authz.DecisionID != "" {
								authzExtras["decisionId"] = authz.DecisionID
							}
						}
					}

					execFn := opts.Executors[nodeKind]
					if execFn == nil {
						msg := fmt.Sprintf("No executor registered for host kind '%s'.", nodeKind)
						recordEv(map[string]any{"kind": "Failed", "code": "missing_executor", "message": msg}, nil, false, nil)
						if onErr := asString(node["onError"]); onErr == "" || onErr == "Fail" {
							setFatal("missing_executor", msg)
						}
						return
					}

					var placement map[string]any
					if opts.Schedule != nil {
						placement, _ = opts.Schedule(node)
					}
					mergedCfg := make(map[string]any)
					for k, v := range asMap(node["config"]) {
						mergedCfg[k] = v
					}
					for k, logic := range asMap(node["configExpr"]) {
						v, err := EvalJSONLogic(logic, bound)
						if err != nil {
							recordEv(map[string]any{"kind": "Failed", "code": "invalid_expression", "message": err.Error()}, nil, false, nil)
							if onErr := asString(node["onError"]); onErr == "" || onErr == "Fail" {
								setFatal("invalid_expression", err.Error())
							}
							return
						}
						mergedCfg[k] = v
					}

					lockSlot := asString(node["lock"])
					if lockSlot == "" {
						lockSlot = asString(node["resource"])
					}
					safeRetries := 0
					if r, ok := isIntNumber(node["retries"]); ok && r > 0 {
						safeRetries = r
					}
					maxAttempts := 1 + safeRetries
					if desc == nil || ((effTrust == TrustT2 || effTrust == TrustT3) && !desc.Idempotent) {
						maxAttempts = 1
					}
					timeoutMs := 0
					if tm, ok := isIntNumber(node["timeoutMs"]); ok && tm > 0 {
						timeoutMs = tm
					}
					retryDelayMs := 0
					if rd, ok := isIntNumber(node["retryDelayMs"]); ok && rd > 0 {
						retryDelayMs = rd
					}

					var lastErr error
					var rawRes any
					succeeded := false
					for attempt := 0; attempt < maxAttempts; attempt++ {
						rawRes, lastErr = ictx.lockPool.withLock(lockSlot, func() (any, error) {
							ctx := context.Background()
							var cancel context.CancelFunc
							if timeoutMs > 0 {
								ctx, cancel = context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
								defer cancel()
							}
							type callOut struct {
								val any
								err error
							}
							ch := make(chan callOut, 1)
							go func() {
								v, e := execFn(HostCallContext{
									Ctx:       ctx,
									Node:      node,
									Inputs:    bound,
									Config:    mergedCfg,
									Env:       nonSecretEnv,
									Placement: placement,
								})
								ch <- callOut{val: v, err: e}
							}()
							select {
							case res := <-ch:
								return res.val, res.err
							case <-ctx.Done():
								return nil, &CodedError{Code: "node_timeout", Message: fmt.Sprintf("Node '%s' timed out after %dms", nid, timeoutMs)}
							}
						})
						if lastErr == nil {
							succeeded = true
							break
						}
						if attempt+1 < maxAttempts && retryDelayMs > 0 {
							time.Sleep(time.Duration(retryDelayMs) * time.Millisecond)
						}
					}

					extraFields := make(map[string]any)
					if placement != nil {
						extraFields["placement"] = placement
					}
					if succeeded {
						val := rawRes
						var extras map[string]any
						var execMeta map[string]any
						if hr, ok := rawRes.(HostExecResult); ok {
							val = hr.Value
							extras = hr.Extras
							execMeta = hr.Executor
						} else if hrp, ok := rawRes.(*HostExecResult); ok && hrp != nil {
							val = hrp.Value
							extras = hrp.Extras
							execMeta = hrp.Executor
						}
						if extras != nil || authzExtras != nil {
							merged := make(map[string]any)
							for k, v := range extras {
								merged[k] = v
							}
							if authzExtras != nil {
								merged["authz"] = authzExtras
							}
							extraFields["extras"] = merged
						}
						if desc != nil && desc.Version != "" {
							mergedExec := make(map[string]any, len(execMeta)+1)
							mergedExec["version"] = desc.Version
							for k, v := range execMeta {
								mergedExec[k] = v
							}
							execMeta = mergedExec
						}
						if len(execMeta) > 0 {
							extraFields["executor"] = execMeta
						}
						dig, _ := SHA256ValueDigest(val)
						recordEv(map[string]any{"kind": "Produced", "value": val, "digest": dig}, val, true, extraFields)
					} else {
						code := "host_error"
						var ce *CodedError
						if errors.As(lastErr, &ce) && ce.Code != "" {
							code = ce.Code
						}
						if authzExtras != nil {
							extraFields["extras"] = map[string]any{"authz": authzExtras}
						}
						recordEv(map[string]any{"kind": "Failed", "code": code, "message": lastErr.Error()}, nil, false, extraFields)
						if onErr := asString(node["onError"]); onErr == "" || onErr == "Fail" {
							setFatal(code, lastErr.Error())
						}
					}
				}
			}(nodeID)
		}
		wg.Wait()

		if fatalCode != "" {
			trace, _ := makeTrace(flow, plan.DocumentDigest, events, len(plan.OrderedNodeIDs), ictx.collectedSecrets, map[string]any{}, ictx.lockPool.snapshot(), nil)
			return RunResult{
				Status:  "Failed",
				Code:    fatalCode,
				Message: RedactString(fatalMsg, ictx.collectedSecrets),
				Trace:   trace,
			}, nil
		}

		if len(awaitHits) > 0 {
			sort.Slice(awaitHits, func(i, j int) bool { return awaitHits[i].seq < awaitHits[j].seq })
			chosen := awaitHits[0]
			chosenID := asString(chosen.node["id"])
			if len(awaitHits) > 1 {
				deferred := make(map[string]bool)
				for _, a := range awaitHits[1:] {
					deferred[asString(a.node["id"])] = true
					delete(outcomes, asString(a.node["id"]))
				}
				var kept []map[string]any
				for _, ev := range events {
					if !deferred[asString(ev["nodeId"])] {
						kept = append(kept, ev)
					}
				}
				events = kept
			}

			completed := make(map[string]bool)
			for k := range outcomes {
				if k != chosenID {
					completed[k] = true
				}
			}
			remaining := make(map[string]bool)
			for _, id := range plan.OrderedNodeIDs {
				if !completed[id] {
					remaining[id] = true
				}
			}
			pins := computeMinimalPins(flow, completed, remaining, values)
			redactedPins := make(map[string]any, len(pins))
			for k, v := range pins {
				redactedPins[k] = RedactValue(v, ictx.collectedSecrets)
			}
			ctxMap := make(map[string]any)
			ctxKeys := asSlice(chosen.node["context"])
			if len(ctxKeys) > 0 {
				for _, rk := range ctxKeys {
					k := asString(rk)
					if v, ok := chosen.bound[k]; ok {
						ctxMap[k] = RedactValue(v, ictx.collectedSecrets)
					}
				}
			} else {
				for k, v := range chosen.bound {
					ctxMap[k] = RedactValue(v, ictx.collectedSecrets)
				}
			}

			suspID := ""
			if opts.NewSuspensionID != nil {
				suspID = opts.NewSuspensionID()
			} else {
				suspID = randomID()
			}
			if !suspensionIDRe.MatchString(suspID) {
				return RunResult{Status: "Failed", Code: "invalid_suspension", Message: "Invalid suspensionId."}, nil
			}
			aw := asString(chosen.node["awaiting"])
			if aw == "" {
				aw = "approval"
			}
			var priorSettled []map[string]any
			for _, ev := range events {
				om := asMap(ev["outcome"])
				if asString(ev["nodeId"]) == chosenID && asString(om["kind"]) == "Skipped" && asString(om["reason"]) == "Awaiting" {
					continue
				}
				priorSettled = append(priorSettled, ev)
			}
			redactedPrior := redactEvents(priorSettled, ictx.collectedSecrets)
			priorAny := make([]any, len(redactedPrior))
			for i, pe := range redactedPrior {
				priorAny[i] = StripEventDigest(pe)
			}

			// Compute gates for downstream gated host nodes wired from chosenID.
			var gatedEdges []map[string]any
			for _, re := range asSlice(flow["edges"]) {
				em := asMap(re)
				if asString(em["from"]) == chosenID {
					gatedEdges = append(gatedEdges, em)
				}
			}
			sort.Slice(gatedEdges, func(i, j int) bool {
				ti, tj := asString(gatedEdges[i]["to"]), asString(gatedEdges[j]["to"])
				if ti != tj {
					return ti < tj
				}
				return asString(gatedEdges[i]["toPort"]) < asString(gatedEdges[j]["toPort"])
			})
			var gates []any
			for _, ge := range gatedEdges {
				target := byID[asString(ge["to"])]
				if target == nil || asString(target["type"]) != "host" {
					continue
				}
				toPort := asString(ge["toPort"])
				if !ownerPortsForHost(target, opts.Registry)[toPort] {
					continue
				}
				tID := asString(target["id"])
				tKind := asString(target["kind"])
				var tDescTrust TrustTier
				if opts.Registry != nil {
					if td, ok := opts.Registry[tKind]; ok {
						tDescTrust = td.Trust
					}
				}
				var otherEdges []map[string]any
				allOtherPinned := true
				for _, re := range asSlice(flow["edges"]) {
					oe := asMap(re)
					if asString(oe["to"]) == tID && asString(oe["from"]) != chosenID {
						otherEdges = append(otherEdges, oe)
						if _, ok := values[asString(oe["from"])]; !ok {
							allOtherPinned = false
						}
					}
				}
				cfgExpr := asMap(target["configExpr"])
				hasConfigExpr := len(cfgExpr) > 0
				dynamic := !allOtherPinned
				rawCfg := make(map[string]any)
				for ck, cv := range asMap(target["config"]) {
					rawCfg[ck] = cv
				}
				if allOtherPinned && hasConfigExpr {
					pinnedBound := make(map[string]any)
					for _, oe := range otherEdges {
						pinnedBound[asString(oe["toPort"])] = values[asString(oe["from"])]
					}
					evalOK := true
					for ck, logic := range cfgExpr {
						v, err := EvalJSONLogic(logic, pinnedBound)
						if err != nil {
							evalOK = false
							break
						}
						rawCfg[ck] = v
					}
					dynamic = !evalOK
				}
				redactedCfg := make(map[string]any, len(rawCfg))
				for ck, cv := range rawCfg {
					redactedCfg[ck] = RedactValue(cv, ictx.collectedSecrets)
				}
				gateObj := map[string]any{
					"nodeId":         tID,
					"kind":           tKind,
					"effectiveTrust": string(EffectiveHostTrust(tDescTrust, TrustTier(asString(target["trust"])))),
					"port":           toPort,
					"shape":          nodeShapes[tID],
					"dynamic":        dynamic,
				}
				if len(redactedCfg) > 0 {
					gateObj["config"] = redactedCfg
				}
				gates = append(gates, gateObj)
			}

			susp := map[string]any{
				"suspensionId":   suspID,
				"flowId":         asString(flow["id"]),
				"atNodeId":       chosenID,
				"awaiting":       aw,
				"schemaId":       asString(chosen.node["schemaId"]),
				"reason":         "await",
				"resumeAt":       float64(chosen.seq),
				"documentDigest": plan.DocumentDigest,
				"suspendedAt":    time.Now().UTC().Format(time.RFC3339Nano),
				"pins":           redactedPins,
				"context":        ctxMap,
				"priorEvents":    priorAny,
			}
			if len(gates) > 0 {
				susp["gates"] = gates
			}
			suspDig, err := ComputeSuspensionDigest(susp)
			if err != nil {
				return RunResult{}, err
			}
			susp["suspensionDigest"] = suspDig
			if len(opts.SuspensionSecret) > 0 {
				susp["signature"] = map[string]any{
					"alg":   "hmac-sha256",
					"value": SignSuspensionHMAC(suspDig, opts.SuspensionSecret),
				}
			}
			trace, _ := makeTrace(flow, plan.DocumentDigest, events, len(plan.OrderedNodeIDs), ictx.collectedSecrets, map[string]any{}, ictx.lockPool.snapshot(), nil)
			return RunResult{Status: "Suspended", Suspension: susp, Trace: trace}, nil
		}
	}

	// Collect outputs.
	outputs := make(map[string]any)
	outSpec := asMap(flow["outputs"])
	if len(outSpec) > 0 {
		for outName, rawNID := range outSpec {
			nid := asString(rawNID)
			if v, ok := values[nid]; ok {
				outputs[outName] = v
			}
		}
	} else {
		for _, rt := range asSlice(flow["targets"]) {
			nid := asString(rt)
			if v, ok := values[nid]; ok {
				outputs[nid] = v
			}
		}
	}

	// Deliveries & shortfalls.
	delivers := asSlice(flow["deliver"])
	sortedPreview := redactEvents(events, ictx.collectedSecrets)
	previewFindings := computeFindings(sortedPreview)
	if len(delivers) > 0 {
		var shortfalls []map[string]any
		for _, rd := range delivers {
			d := asMap(rd)
			dn := asString(d["node"])
			because := asString(d["because"])
			out := outcomes[dn]
			if out == nil {
				why := because
				if why == "" {
					why = fmt.Sprintf("'%s' never ran", dn)
				}
				shortfalls = append(shortfalls, map[string]any{"node": dn, "why": why})
				continue
			}
			switch asString(out["kind"]) {
			case "Skipped":
				why := because
				if why == "" {
					why = fmt.Sprintf("'%s' was skipped (%s)", dn, asString(out["reason"]))
				}
				shortfalls = append(shortfalls, map[string]any{"node": dn, "why": why})
				continue
			case "Failed":
				why := because
				if why == "" {
					why = fmt.Sprintf("'%s' failed (%s: %s)", dn, asString(out["code"]), asString(out["message"]))
				}
				shortfalls = append(shortfalls, map[string]any{"node": dn, "why": why})
				continue
			}
			if exp, hasExp := d["expect"]; hasExp && exp != nil {
				val := values[dn]
				ctxMap, ok := val.(map[string]any)
				if !ok {
					ctxMap = map[string]any{"value": val}
				}
				okPred, err := EvalPredicate(exp, ctxMap)
				if err != nil || !okPred {
					why := because
					if why == "" {
						why = fmt.Sprintf("'%s' did not meet deliver expectation", dn)
					}
					shortfalls = append(shortfalls, map[string]any{"node": dn, "why": why})
					continue
				}
			}
			upSet := upstreamNodeSet(dn, flow)
			var lostDetails []string
			for _, f := range previewFindings {
				if asString(f["level"]) == "Unaccounted" && len(asSlice(f["path"])) == 1 && upSet[asString(f["nodeId"])] {
					lostDetails = append(lostDetails, fmt.Sprintf("%s took %v and handed on %v", asString(f["nodeId"]), f["entered"], f["left"]))
				}
			}
			if len(lostDetails) > 0 {
				why := fmt.Sprintf("on the way to '%s' something went missing: %s", dn, strings.Join(lostDetails, "; "))
				if because != "" {
					why += ": " + because
				}
				shortfalls = append(shortfalls, map[string]any{"node": dn, "why": why, "lost": true})
			}
		}

		otherFaults := false
		for _, ev := range sortedPreview {
			if len(asSlice(ev["path"])) != 1 {
				continue
			}
			om := asMap(ev["outcome"])
			k := asString(om["kind"])
			r := asString(om["reason"])
			if k == "Failed" || (k == "Skipped" && r != "PredicateFalse" && r != "UpstreamSkipped") {
				otherFaults = true
				break
			}
		}
		isPartial := len(shortfalls) > 0 || otherFaults
		traceShortfalls := shortfalls
		if !isPartial {
			traceShortfalls = nil
		}
		trace, _ := makeTrace(flow, plan.DocumentDigest, events, len(plan.OrderedNodeIDs), ictx.collectedSecrets, outputs, ictx.lockPool.snapshot(), traceShortfalls)
		if isPartial {
			return RunResult{Status: "Partial", Outputs: outputs, Shortfalls: shortfalls, Trace: trace}, nil
		}
		return RunResult{Status: "Ok", Outputs: outputs, Trace: trace}, nil
	}

	trace, _ := makeTrace(flow, plan.DocumentDigest, events, len(plan.OrderedNodeIDs), ictx.collectedSecrets, outputs, ictx.lockPool.snapshot(), nil)
	for _, ev := range asSlice(trace["events"]) {
		em := asMap(ev)
		if len(asSlice(em["path"])) == 1 && asString(asMap(em["outcome"])["kind"]) != "Produced" {
			return RunResult{Status: "Partial", Outputs: outputs, Shortfalls: []map[string]any{}, Trace: trace}, nil
		}
	}
	return RunResult{Status: "Ok", Outputs: outputs, Trace: trace}, nil
}

// VerifyAccounting checks top-level node accounting conservation on a TraceRecord.
func VerifyAccounting(trace map[string]any) (bool, string) {
	acc := asMap(trace["accounting"])
	balanced, _ := acc["balanced"].(bool)
	entered, _ := isIntNumber(acc["entered"])
	left, _ := isIntNumber(acc["left"])
	dropped, _ := isIntNumber(acc["dropped"])
	if !balanced {
		return false, fmt.Sprintf("Accounting marked unbalanced (%d != %d + %d)", entered, left, dropped)
	}
	if entered != left+dropped {
		return false, fmt.Sprintf("Conservation violated: %d != %d + %d", entered, left, dropped)
	}
	reasonsSum := 0
	for _, v := range asMap(acc["reasons"]) {
		n, _ := isIntNumber(v)
		reasonsSum += n
	}
	if reasonsSum != dropped {
		return false, fmt.Sprintf("Reasons sum (%d) != dropped (%d)", reasonsSum, dropped)
	}
	actualLeft := 0
	topCount := 0
	for _, re := range asSlice(trace["events"]) {
		em := asMap(re)
		if len(asSlice(em["path"])) != 1 {
			continue
		}
		topCount++
		if asString(asMap(em["outcome"])["kind"]) == "Produced" {
			actualLeft++
		}
	}
	actualDropped := topCount - actualLeft
	if actualLeft != left || actualDropped != dropped {
		return false, fmt.Sprintf("Event ledger mismatch (%d/%d vs %d/%d)", actualLeft, actualDropped, left, dropped)
	}
	return true, ""
}

func isValidApprovalAnswer(v any) bool {
	m, ok := v.(map[string]any)
	if !ok || m == nil {
		return false
	}
	_, okBool := m["approved"].(bool)
	return okBool
}

func ownerPortsForHost(node map[string]any, reg map[string]ExecutorDescriptor) map[string]bool {
	out := make(map[string]bool)
	kind := asString(node["kind"])
	desc, hasDesc := reg[kind]
	eff := EffectiveHostTrust(desc.Trust, TrustTier(asString(node["trust"])))
	if hasDesc {
		for _, p := range desc.Inputs {
			if p.OwnerAnswer {
				out[p.Name] = true
			}
		}
	}
	if (eff == TrustT2 || eff == TrustT3) && (!hasDesc || len(desc.Inputs) == 0) {
		out["approval"] = true
	}
	return out
}

func hasUnsettledGatedHost(
	body map[string]any,
	unsettled map[string]bool,
	reg map[string]ExecutorDescriptor,
	subflows map[string]map[string]any,
	grants map[string]bool,
	topShapes map[string]string,
	isTopLevel bool,
	enclosingGrant bool,
	seenFlows map[string]bool,
) bool {
	for _, rn := range asSlice(body["nodes"]) {
		node := asMap(rn)
		id := asString(node["id"])
		if unsettled != nil && !unsettled[id] {
			continue
		}
		nodeGrant := enclosingGrant || (isTopLevel && topShapes[id] != "" && grants[topShapes[id]])
		switch asString(node["type"]) {
		case "host":
			desc := reg[asString(node["kind"])]
			eff := EffectiveHostTrust(desc.Trust, TrustTier(asString(node["trust"])))
			if (eff == TrustT2 || eff == TrustT3) && !nodeGrant {
				return true
			}
		case "forEach", "repeat":
			if hasUnsettledGatedHost(asMap(node["body"]), nil, reg, subflows, grants, topShapes, false, nodeGrant, seenFlows) {
				return true
			}
		case "call":
			fn := asString(node["flow"])
			callee := subflows[fn]
			if callee != nil && !seenFlows[fn] {
				nextSeen := make(map[string]bool, len(seenFlows)+1)
				for k, v := range seenFlows {
					nextSeen[k] = v
				}
				nextSeen[fn] = true
				hasValidPin := false
				if pin := asString(node["pin"]); strings.HasPrefix(pin, "content:") {
					if actual, err := ComputeDocumentDigest(callee, subflows, nil); err == nil && actual == strings.TrimPrefix(pin, "content:") {
						hasValidPin = true
					}
				}
				if hasUnsettledGatedHost(callee, nil, reg, subflows, grants, topShapes, false, nodeGrant && hasValidPin, nextSeen) {
					return true
				}
			}
		}
	}
	return false
}

func computeMinimalPins(flow map[string]any, completed, remaining map[string]bool, values map[string]any) map[string]any {
	needed := make(map[string]bool)
	for _, re := range asSlice(flow["edges"]) {
		e := asMap(re)
		from := asString(e["from"])
		to := asString(e["to"])
		if completed[from] && remaining[to] {
			needed[from] = true
		}
	}
	for _, rt := range asSlice(flow["targets"]) {
		if completed[asString(rt)] {
			needed[asString(rt)] = true
		}
	}
	for _, v := range asMap(flow["outputs"]) {
		if completed[asString(v)] {
			needed[asString(v)] = true
		}
	}
	for _, rd := range asSlice(flow["deliver"]) {
		dn := asString(asMap(rd)["node"])
		if completed[dn] {
			needed[dn] = true
		}
	}
	pins := make(map[string]any)
	for id := range needed {
		if v, ok := values[id]; ok {
			pins[id] = v
		}
	}
	return pins
}

func upstreamNodeSet(nodeID string, flow map[string]any) map[string]bool {
	into := make(map[string][]string)
	for _, re := range asSlice(flow["edges"]) {
		e := asMap(re)
		to := asString(e["to"])
		into[to] = append(into[to], asString(e["from"]))
	}
	seen := make(map[string]bool)
	q := []string{nodeID}
	for len(q) > 0 {
		cur := q[0]
		q = q[1:]
		if seen[cur] {
			continue
		}
		seen[cur] = true
		q = append(q, into[cur]...)
	}
	return seen
}

func compareIntPaths(a, b []any) int {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	for i := 0; i < n; i++ {
		ai, _ := isIntNumber(a[i])
		bi, _ := isIntNumber(b[i])
		if ai != bi {
			return ai - bi
		}
	}
	return len(a) - len(b)
}

func redactEvents(events []map[string]any, secrets map[string]bool) []map[string]any {
	cp := make([]map[string]any, len(events))
	copy(cp, events)
	sort.Slice(cp, func(i, j int) bool {
		return compareIntPaths(asSlice(cp[i]["path"]), asSlice(cp[j]["path"])) < 0
	})
	out := make([]map[string]any, len(cp))
	for i, raw := range cp {
		ev := StripEventDigest(raw)
		om := asMap(ev["outcome"])
		switch asString(om["kind"]) {
		case "Produced":
			redactedVal := RedactValue(om["value"], secrets)
			c1, _ := CanonicalJSON(redactedVal)
			c2, _ := CanonicalJSON(om["value"])
			tainted, _ := ev["tainted"].(bool)
			if len(secrets) > 0 && c1 != c2 {
				tainted = true
			}
			ev["outcome"] = map[string]any{
				"kind":   "Produced",
				"value":  redactedVal,
				"digest": om["digest"],
			}
			if tainted {
				ev["tainted"] = true
			} else {
				delete(ev, "tainted")
			}
		case "Failed":
			msg := asString(om["message"])
			redMsg := RedactString(msg, secrets)
			tainted, _ := ev["tainted"].(bool)
			if redMsg != msg {
				tainted = true
			}
			ev["outcome"] = map[string]any{
				"kind":    "Failed",
				"code":    om["code"],
				"message": redMsg,
			}
			if tainted {
				ev["tainted"] = true
			} else {
				delete(ev, "tainted")
			}
		}
		out[i] = ev
	}
	return out
}

func computeFindings(events []map[string]any) []map[string]any {
	findings := []map[string]any{}
	for _, ev := range events {
		if asString(asMap(ev["outcome"])["kind"]) != "Produced" {
			continue
		}
		ex := asMap(ev["extras"])
		if len(ex) == 0 {
			continue
		}
		inVal, hasIn := isIntNumber(ex["accountedIn"])
		outVal, hasOut := isIntNumber(ex["accountedOut"])
		if !hasIn && !hasOut {
			continue
		}
		f := map[string]any{
			"path":    ev["path"],
			"nodeId":  ev["nodeId"],
			"entered": float64(inVal),
			"left":    float64(outVal),
		}
		if because := asString(ex["accountedBecause"]); because != "" {
			f["because"] = because
		}
		if !hasIn || !hasOut {
			f["level"] = "Unstated"
			f["dropped"] = float64(0)
			findings = append(findings, f)
			continue
		}
		dropped, _ := isIntNumber(ex["accountedDropped"])
		f["dropped"] = float64(dropped)
		if inVal-outVal-dropped > 0 {
			f["level"] = "Unaccounted"
		} else {
			f["level"] = "Accounted"
		}
		findings = append(findings, f)
	}
	return findings
}

var knownFailureCodes = map[string]bool{
	"host_error":          true,
	"node_timeout":        true,
	"repeat_exhausted":    true,
	"foreach_not_array":   true,
	"foreach_item_failed": true,
	"missing_executor":    true,
	"unknown_subflow":     true,
	"subflow_suspended":   true,
	"policy_denied":       true,
	"invalid_expression":  true,
}

func computeAccounting(entered int, events []map[string]any) map[string]any {
	left := 0
	dropped := 0
	reasons := make(map[string]any)
	reasonCounts := make(map[string]int)
	for _, ev := range events {
		if len(asSlice(ev["path"])) != 1 {
			continue
		}
		om := asMap(ev["outcome"])
		switch asString(om["kind"]) {
		case "Produced":
			left++
		case "Skipped":
			dropped++
			k := "Skipped:" + asString(om["reason"])
			reasonCounts[k]++
		default:
			dropped++
			c := asString(om["code"])
			if !knownFailureCodes[c] {
				c = "host_error"
			}
			k := "Failed:" + c
			reasonCounts[k]++
		}
	}
	rSum := 0
	for k, v := range reasonCounts {
		reasons[k] = float64(v)
		rSum += v
	}
	return map[string]any{
		"entered":  float64(entered),
		"left":     float64(left),
		"dropped":  float64(dropped),
		"balanced": entered == left+dropped && rSum == dropped,
		"reasons":  reasons,
	}
}

func makeTrace(
	flow map[string]any,
	docDigest string,
	events []map[string]any,
	entered int,
	secrets map[string]bool,
	outputs map[string]any,
	locks map[string]any,
	shortfalls []map[string]any,
) (map[string]any, error) {
	sorted := redactEvents(events, secrets)
	evAny := make([]any, len(sorted))
	for i, e := range sorted {
		evAny[i] = e
	}
	findings := computeFindings(sorted)
	fAny := make([]any, len(findings))
	for i, f := range findings {
		fAny[i] = f
	}
	sfAny := make([]any, len(shortfalls))
	for i, s := range shortfalls {
		sfAny[i] = s
	}
	outDig, err := SHA256ValueDigest(outputs)
	if err != nil {
		return nil, err
	}
	rawTrace := map[string]any{
		"flowId":         asString(flow["id"]),
		"version":        flow["version"],
		"documentDigest": docDigest,
		"outputsDigest":  outDig,
		"events":         evAny,
		"findings":       fAny,
		"shortfalls":     sfAny,
		"accounting":     computeAccounting(entered, sorted),
		"locks":          locks,
	}
	return FinalizeTrace(rawTrace)
}

func appendPath(prefix []int, seq int) []any {
	out := make([]any, len(prefix)+1)
	for i, p := range prefix {
		out[i] = float64(p)
	}
	out[len(prefix)] = float64(seq)
	return out
}

func randomID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return "susp-" + hex.EncodeToString(b[:])
}
