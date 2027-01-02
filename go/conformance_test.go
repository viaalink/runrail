// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

package runrail_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	runrail "github.com/viaalink/runrail/go"
)

type suiteFile struct {
	DefaultSuspensionSecret       string        `json:"defaultSuspensionSecret"`
	FixtureRegistry               fixtureReg    `json:"fixtureRegistry"`
	JCSVectors                    []jcsVector   `json:"jcsVectors"`
	DocumentDigestExclusionVector docExclVector `json:"documentDigestExclusionVector"`
	Cases                         []suiteCase   `json:"cases"`
}

type fixtureReg struct {
	Executors map[string]runrail.ExecutorDescriptor `json:"executors"`
}

type jcsVector struct {
	Name      string `json:"name"`
	Input     any    `json:"input"`
	InputText string `json:"inputText"`
	Canonical string `json:"canonical"`
	Digest    string `json:"digest"`
}

type docExclVector struct {
	Name           string         `json:"name"`
	FlowA          map[string]any `json:"flowA"`
	FlowB          map[string]any `json:"flowB"`
	Intermediates  map[string]any `json:"intermediates"`
	ExpectedDigest string         `json:"expectedDigest"`
}

type suiteCase struct {
	ID   string         `json:"id"`
	Desc string         `json:"description"`
	Kind string         `json:"kind"`
	Raw  map[string]any `json:"-"`
}

func (c *suiteCase) UnmarshalJSON(data []byte) error {
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	c.Raw = raw
	c.ID, _ = raw["id"].(string)
	c.Desc, _ = raw["description"].(string)
	c.Kind, _ = raw["kind"].(string)
	return nil
}

func loadSuite(t *testing.T) suiteFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "spec", "v1", "conformance", "suite.json"))
	if err != nil {
		t.Fatalf("read suite.json: %v", err)
	}
	var s suiteFile
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatalf("parse suite.json: %v", err)
	}
	return s
}

func loadFlowSchemaDefs(t *testing.T) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "spec", "v1", "flow.schema.json"))
	if err != nil {
		t.Fatalf("read flow.schema.json: %v", err)
	}
	var s map[string]any
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatalf("parse flow.schema.json: %v", err)
	}
	defs, _ := s["$defs"].(map[string]any)
	return defs
}

func deepClone(v any) any {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		panic(err)
	}
	return out
}

func deepCloneMap(m map[string]any) map[string]any {
	if m == nil {
		return nil
	}
	return deepClone(m).(map[string]any)
}

func stringSlicesEqual(a, b []string) bool {
	if len(a) == 0 && len(b) == 0 {
		return true
	}
	return reflect.DeepEqual(a, b)
}

func jsonEqual(a, b any) bool {
	ca, errA := runrail.CanonicalJSON(a)
	cb, errB := runrail.CanonicalJSON(b)
	if errA != nil || errB != nil {
		return reflect.DeepEqual(a, b)
	}
	return ca == cb
}

func toJSONStr(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func mapToDescriptors(m map[string]any) map[string]runrail.ExecutorDescriptor {
	b, err := json.Marshal(m)
	if err != nil {
		return nil
	}
	var out map[string]runrail.ExecutorDescriptor
	if err := json.Unmarshal(b, &out); err != nil {
		return nil
	}
	return out
}

func mapToSubflows(v any) map[string]map[string]any {
	m, ok := v.(map[string]any)
	if !ok {
		return nil
	}
	out := make(map[string]map[string]any, len(m))
	for k, sv := range m {
		if sm, ok := sv.(map[string]any); ok {
			out[k] = sm
		}
	}
	return out
}

func toStringSlice(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, x := range arr {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func toIntMap(v any) map[string]int {
	m, ok := v.(map[string]any)
	if !ok {
		return nil
	}
	out := make(map[string]int, len(m))
	for k, val := range m {
		if f, ok := val.(float64); ok {
			out[k] = int(f)
		}
	}
	return out
}

func mockExecutors() map[string]runrail.HostExecutor {
	return map[string]runrail.HostExecutor{
		"mock.const": func(ctx runrail.HostCallContext) (any, error) {
			return ctx.Config["value"], nil
		},
		"mock.fail": func(ctx runrail.HostCallContext) (any, error) {
			msg := "forced failure"
			if s, ok := ctx.Config["message"].(string); ok && s != "" {
				msg = s
			}
			return nil, errors.New(msg)
		},
		"mock.custom_err": func(ctx runrail.HostCallContext) (any, error) {
			return nil, &runrail.CodedError{Code: "custom_db_timeout", Message: "Custom database timeout"}
		},
		"mock.secret_consumer": func(ctx runrail.HostCallContext) (any, error) {
			sec := ctx.Inputs["secret"]
			return map[string]any{
				"receivedLiveSecret": sec == "sk-live-rebind-secret",
				"echoed":             sec,
			}, nil
		},
		"mock.t2_action": func(ctx runrail.HostCallContext) (any, error) {
			actor := "owner"
			if ap, ok := ctx.Inputs["approval"].(map[string]any); ok {
				if a, ok := ap["actor"].(string); ok && a != "" {
					actor = a
				}
			}
			return map[string]any{
				"executed":   true,
				"approvedBy": actor,
			}, nil
		},
		"mock.ping_host": func(ctx runrail.HostCallContext) (any, error) {
			if ctx.Inputs["host"] == "bad-host" {
				return nil, errors.New("unreachable")
			}
			host := any("unknown")
			if h, ok := ctx.Inputs["host"]; ok && h != nil {
				host = h
			}
			return map[string]any{"host": host, "ok": true}, nil
		},
		"mock.typed_int": func(ctx runrail.HostCallContext) (any, error) {
			if f, ok := ctx.Inputs["count"].(float64); ok {
				return f, nil
			}
			return float64(0), nil
		},
		"mock.slow_gpu": func(ctx runrail.HostCallContext) (any, error) {
			ms := 30.0
			if f, ok := ctx.Config["ms"].(float64); ok {
				ms = f
			}
			time.Sleep(time.Duration(ms) * time.Millisecond)
			return map[string]any{"ok": true}, nil
		},
		"mock.echo_placement": func(ctx runrail.HostCallContext) (any, error) {
			dev := "self"
			rung := "local"
			if ctx.Placement != nil {
				if d, ok := ctx.Placement["device"].(string); ok && d != "" {
					dev = d
				}
				if r, ok := ctx.Placement["rung"].(string); ok && r != "" {
					rung = r
				}
			}
			return map[string]any{"device": dev, "rung": rung}, nil
		},
		"mock.lossy_filter": func(ctx runrail.HostCallContext) (any, error) {
			return runrail.HostExecResult{
				Value: []any{float64(1), float64(2), float64(3), float64(4), float64(5), float64(6), float64(7)},
				Extras: map[string]any{
					"accountedIn":      float64(10),
					"accountedOut":     float64(7),
					"accountedDropped": float64(1),
					"accountedBecause": "1 duplicate removed (2 silently lost!)",
				},
			}, nil
		},
		"probe.http": func(ctx runrail.HostCallContext) (any, error) {
			u := any("https://example.invalid/health")
			if v, ok := ctx.Inputs["url"]; ok && v != nil {
				u = v
			}
			return map[string]any{"status": float64(503), "url": u}, nil
		},
		"service.restart": func(ctx runrail.HostCallContext) (any, error) {
			svc := any("api")
			if v, ok := ctx.Inputs["service"]; ok && v != nil {
				svc = v
			}
			approved := false
			if ap, ok := ctx.Inputs["approval"].(map[string]any); ok {
				if b, ok := ap["approved"].(bool); ok {
					approved = b
				}
			}
			return map[string]any{"restarted": true, "service": svc, "approved": approved}, nil
		},
		"notify.log": func(ctx runrail.HostCallContext) (any, error) {
			return map[string]any{"logged": true, "approval": ctx.Inputs["approval"]}, nil
		},
		"mock.echo_fail_secret": func(ctx runrail.HostCallContext) (any, error) {
			return nil, fmt.Errorf("Upstream rejected auth header: %v", ctx.Inputs["header"])
		},
		"mock.t1_versioned": func(ctx runrail.HostCallContext) (any, error) {
			return runrail.HostExecResult{
				Value:    map[string]any{"ok": true},
				Executor: map[string]any{"model": "qwen2.5-7b-instruct"},
			}, nil
		},
		"mock.t2_idempotent": func(ctx runrail.HostCallContext) (any, error) {
			approved := false
			if ap, ok := ctx.Inputs["approval"].(map[string]any); ok {
				if b, ok := ap["approved"].(bool); ok {
					approved = b
				}
			}
			return map[string]any{"executed": true, "idempotent": true, "approved": approved}, nil
		},
		"mock.t2_slow": func(ctx runrail.HostCallContext) (any, error) {
			ms := 40.0
			if f, ok := ctx.Config["ms"].(float64); ok {
				ms = f
			}
			time.Sleep(time.Duration(ms) * time.Millisecond)
			return map[string]any{"executed": true, "slow": true}, nil
		},
		"mock.t2_idempotent_fail": func(ctx runrail.HostCallContext) (any, error) {
			return nil, errors.New("idempotent gated executor forced failure")
		},
		"mock.unregistered_fail": func(ctx runrail.HostCallContext) (any, error) {
			return nil, errors.New("unregistered executor forced failure")
		},
	}
}

func mockScheduler(node map[string]any) (map[string]any, error) {
	if needs, ok := node["needs"].([]any); ok {
		for _, n := range needs {
			if n == "llm.gpu" {
				return map[string]any{"device": "gpu-node-1", "rung": "nats-mesh"}, nil
			}
		}
	}
	return map[string]any{"device": "local-host", "rung": "local"}, nil
}

type memConsumeStore struct {
	mu    sync.Mutex
	used  map[string]bool
	calls int
}

func newMemConsumeStore() *memConsumeStore {
	return &memConsumeStore{used: map[string]bool{}}
}

func (m *memConsumeStore) hook(req runrail.ConsumeSuspensionRequest) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	if m.used[req.SuspensionID] {
		return false, nil
	}
	m.used[req.SuspensionID] = true
	return true, nil
}

func (m *memConsumeStore) getCalls() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.calls
}

func resolveConsumeHook(spec any, mem *memConsumeStore, onExtra func()) func(runrail.ConsumeSuspensionRequest) (bool, error) {
	if spec == nil {
		return nil
	}
	if s, ok := spec.(string); ok {
		if s == "throws" {
			return func(req runrail.ConsumeSuspensionRequest) (bool, error) {
				if onExtra != nil {
					onExtra()
				}
				return false, errors.New("simulated consumeSuspension store failure")
			}
		}
		if s == "returnsObject" {
			return func(req runrail.ConsumeSuspensionRequest) (bool, error) {
				if onExtra != nil {
					onExtra()
				}
				return false, errors.New("consumeSuspension returned non-boolean object")
			}
		}
	}
	return mem.hook
}

func makeCaseIDFactory(caseID string, preset []string) func() string {
	var mu sync.Mutex
	idx := 0
	return func() string {
		mu.Lock()
		defer mu.Unlock()
		if idx < len(preset) {
			s := preset[idx]
			idx++
			return s
		}
		idx++
		return fmt.Sprintf("susp-%s-%d", caseID, idx)
	}
}

func resolveCaseSecret(raw map[string]any, key string, defaultSecret string) []byte {
	if v, ok := raw[key]; ok {
		if s, ok := v.(string); ok {
			return []byte(s)
		}
		return nil
	}
	if key == "resumeSuspensionSecret" {
		if v, ok := raw["suspensionSecret"]; ok {
			if s, ok := v.(string); ok {
				return []byte(s)
			}
			return nil
		}
	}
	if defaultSecret != "" {
		return []byte(defaultSecret)
	}
	return nil
}

func applySuspensionTamper(orig map[string]any, tamper map[string]any, secretForResign []byte) (map[string]any, error) {
	cp := deepCloneMap(orig)
	if tamper == nil {
		return cp, nil
	}
	op, _ := tamper["op"].(string)
	switch op {
	case "setPin":
		pins, _ := cp["pins"].(map[string]any)
		if pins == nil {
			pins = map[string]any{}
			cp["pins"] = pins
		}
		pins[fmt.Sprint(tamper["name"])] = tamper["value"]
	case "deleteSignature":
		delete(cp, "signature")
	case "setAtNodeId":
		cp["atNodeId"] = fmt.Sprint(tamper["value"])
	case "setSuspensionId":
		cp["suspensionId"] = fmt.Sprint(tamper["value"])
	case "appendPriorEvent":
		pe, _ := cp["priorEvents"].([]any)
		pe = append(pe, tamper["event"])
		cp["priorEvents"] = pe
	case "corruptPinsNull":
		cp["pins"] = nil
	}
	if b, _ := tamper["recomputeSuspensionDigest"].(bool); b {
		dig, err := runrail.ComputeSuspensionDigest(cp)
		if err != nil {
			return nil, err
		}
		cp["suspensionDigest"] = dig
	}
	if b, _ := tamper["resign"].(bool); b && len(secretForResign) > 0 {
		dig, _ := cp["suspensionDigest"].(string)
		cp["signature"] = map[string]any{
			"alg":   "hmac-sha256",
			"value": runrail.SignSuspensionHMAC(dig, secretForResign),
		}
	}
	return cp, nil
}

func findEvent(trace map[string]any, nodeID string) map[string]any {
	if trace == nil {
		return nil
	}
	events, _ := trace["events"].([]any)
	for _, e := range events {
		if em, ok := e.(map[string]any); ok && em["nodeId"] == nodeID {
			return em
		}
	}
	return nil
}

func eventOutcomeLabel(ev map[string]any) string {
	out, _ := ev["outcome"].(map[string]any)
	if out == nil {
		return ""
	}
	kind, _ := out["kind"].(string)
	if kind == "Skipped" {
		reason, _ := out["reason"].(string)
		return "Skipped:" + reason
	}
	return kind
}

func checkNodeOutcomes(t *testing.T, trace map[string]any, expected map[string]any) {
	t.Helper()
	for nodeID, exp := range expected {
		ev := findEvent(trace, nodeID)
		if ev == nil {
			t.Fatalf("missing event for nodeId=%q in trace", nodeID)
		}
		got := eventOutcomeLabel(ev)
		if got != fmt.Sprint(exp) {
			t.Fatalf("node %q outcome=%q want=%q", nodeID, got, fmt.Sprint(exp))
		}
	}
}

func assertCallCounts(t *testing.T, mu *sync.Mutex, actual map[string]int, expected map[string]int) {
	t.Helper()
	if mu != nil {
		mu.Lock()
		defer mu.Unlock()
	}
	for k, want := range expected {
		if actual[k] != want {
			t.Fatalf("executorCallCounts[%q]=%d want=%d (all=%v)", k, actual[k], want, actual)
		}
	}
}

func mustRun(t *testing.T, flow map[string]any, opts runrail.RunOptions) runrail.RunResult {
	t.Helper()
	res, err := runrail.RunFlow(flow, opts)
	if err != nil {
		t.Fatalf("RunFlow error: %v", err)
	}
	return res
}

func mustReplay(t *testing.T, flow map[string]any, trace map[string]any, opts runrail.RunOptions) runrail.ReplayResult {
	t.Helper()
	rep, err := runrail.ReplayFlow(flow, trace, opts)
	if err != nil {
		t.Fatalf("ReplayFlow error: %v", err)
	}
	return rep
}

func TestRFC8785JCSVectors(t *testing.T) {
	suite := loadSuite(t)
	if len(suite.JCSVectors) != 5 {
		t.Fatalf("expected 5 jcsVectors, got %d", len(suite.JCSVectors))
	}

	for _, vec := range suite.JCSVectors {
		t.Run(vec.Name, func(t *testing.T) {
			var got string
			var err error
			if vec.InputText != "" {
				got, err = runrail.CanonicalJSONFromBytes([]byte(vec.InputText))
			} else {
				got, err = runrail.CanonicalJSON(vec.Input)
			}
			if err != nil {
				t.Fatalf("CanonicalJSON error: %v", err)
			}
			if got != vec.Canonical {
				t.Fatalf("canonical mismatch:\n  got:  %s\n  want: %s", got, vec.Canonical)
			}
			if d := runrail.SHA256String(got); d != vec.Digest {
				t.Fatalf("digest mismatch: got %s want %s", d, vec.Digest)
			}
		})
	}
}

func TestRFC8785NegativeZeroProgrammatic(t *testing.T) {
	negZero := math.Copysign(0, -1)
	got, err := runrail.CanonicalJSON(map[string]any{"z": negZero})
	if err != nil {
		t.Fatal(err)
	}
	if got != `{"z":0}` {
		t.Fatalf("expected {\"z\":0}, got %s", got)
	}
}

func TestMerkleDocumentDigestExclusionVector(t *testing.T) {
	suite := loadSuite(t)
	vec := suite.DocumentDigestExclusionVector
	if vec.FlowA == nil || vec.FlowB == nil {
		t.Fatal("missing flowA/flowB in documentDigestExclusionVector")
	}

	if inter := vec.Intermediates; inter != nil {
		nodesA, _ := vec.FlowA["nodes"].([]any)
		if len(nodesA) > 0 {
			ownGot, err := runrail.CanonicalJSON(nodesA[0])
			if err != nil {
				t.Fatalf("CanonicalJSON(flowA.nodes[0]): %v", err)
			}
			if ownGot != inter["ownInput"] {
				t.Fatalf("intermediates.ownInput mismatch: got %s want %v", ownGot, inter["ownInput"])
			}
		}
		if np, ok := inter["nodePreimage"].(string); ok {
			if got := runrail.SHA256String(np); got != inter["nodeShape"] {
				t.Fatalf("intermediates.nodeShape mismatch: got %s want %v", got, inter["nodeShape"])
			}
		}
		if dp, ok := inter["documentPreimage"].(string); ok {
			if got := runrail.SHA256String(dp); got != vec.ExpectedDigest {
				t.Fatalf("intermediates.documentPreimage digest mismatch: got %s want %s", got, vec.ExpectedDigest)
			}
		}
	}

	digA, err := runrail.ComputeDocumentDigest(vec.FlowA, nil, nil)
	if err != nil {
		t.Fatalf("ComputeDocumentDigest(flowA) error: %v", err)
	}
	digB, err := runrail.ComputeDocumentDigest(vec.FlowB, nil, nil)
	if err != nil {
		t.Fatalf("ComputeDocumentDigest(flowB) error: %v", err)
	}
	if digA != vec.ExpectedDigest {
		t.Fatalf("flowA digest mismatch: got %s want %s", digA, vec.ExpectedDigest)
	}
	if digB != vec.ExpectedDigest {
		t.Fatalf("flowB digest mismatch: got %s want %s", digB, vec.ExpectedDigest)
	}
}

func TestConformanceSuite150Cases(t *testing.T) {
	suite := loadSuite(t)
	flowSchemaDefs := loadFlowSchemaDefs(t)
	if len(suite.Cases) != 150 {
		t.Fatalf("expected 150 cases in suite.json, got %d", len(suite.Cases))
	}

	for _, tc := range suite.Cases {
		tc := tc
		t.Run(tc.ID, func(t *testing.T) {
			raw := tc.Raw
			kind := tc.Kind
			if kind == "" {
				kind = "standard"
			}
			expMap, _ := raw["expect"].(map[string]any)

			switch kind {
			case "digestPair":
				flowA, _ := raw["flowA"].(map[string]any)
				flowB, _ := raw["flowB"].(map[string]any)
				dA, err := runrail.ComputeDocumentDigest(flowA, nil, nil)
				if err != nil {
					t.Fatal(err)
				}
				dB, err := runrail.ComputeDocumentDigest(flowB, nil, nil)
				if err != nil {
					t.Fatal(err)
				}
				wantEq, _ := expMap["digestsEqual"].(bool)
				if (dA == dB) != wantEq {
					t.Fatalf("digestsEqual=%v want=%v (dA=%s dB=%s)", dA == dB, wantEq, dA, dB)
				}
				return

			case "standingGrantShape":
				orig, _ := raw["flow"].(map[string]any)
				mut, _ := raw["mutatedFlow"].(map[string]any)
				nodeID, _ := raw["grantNodeId"].(string)
				shapes, err := runrail.ComputeNodeShapes(orig)
				if err != nil {
					t.Fatal(err)
				}
				origShape := shapes[nodeID]
				if !strings.HasPrefix(origShape, "sha256:") {
					t.Fatalf("invalid shape %q", origShape)
				}
				rawAttempt, err := runrail.ValidateAndPlan(orig, runrail.ValidateOptions{
					Registry:       suite.FixtureRegistry.Executors,
					StandingGrants: []string{nodeID},
				})
				if err != nil || rawAttempt.Valid {
					t.Fatalf("raw nodeId grant must fail: valid=%v err=%v", rawAttempt.Valid, err)
				}
				granted, err := runrail.ValidateAndPlan(orig, runrail.ValidateOptions{
					Registry:       suite.FixtureRegistry.Executors,
					StandingGrants: []string{origShape},
				})
				if err != nil || !granted.Valid {
					t.Fatalf("exact shape grant must pass: valid=%v err=%v issues=%+v", granted.Valid, err, granted.Issues)
				}
				afterMut, err := runrail.ValidateAndPlan(mut, runrail.ValidateOptions{
					Registry:       suite.FixtureRegistry.Executors,
					StandingGrants: []string{origShape},
				})
				if err != nil || afterMut.Valid {
					t.Fatalf("mutated flow must invalidate grant: valid=%v err=%v", afterMut.Valid, err)
				}
				return

			case "suspensionHmacVector":
				inp, _ := raw["input"].(map[string]any)
				dig, _ := inp["suspensionDigest"].(string)
				sec, _ := inp["secretUtf8"].(string)
				sigExp, _ := expMap["signature"].(map[string]any)
				got := runrail.SignSuspensionHMAC(dig, []byte(sec))
				if got != sigExp["value"] {
					t.Fatalf("HMAC mismatch: got=%s want=%v", got, sigExp["value"])
				}
				return

			case "secretRedactionCheck":
				flow, _ := raw["flow"].(map[string]any)
				env, _ := raw["env"].(map[string]any)
				params, _ := raw["params"].(map[string]any)
				subflows := mapToSubflows(raw["subflows"])
				res := mustRun(t, flow, runrail.RunOptions{
					Registry:  suite.FixtureRegistry.Executors,
					Executors: mockExecutors(),
					Subflows:  subflows,
					Env:       env,
					Params:    params,
				})
				expStatus := "Failed"
				if s, ok := expMap["status"].(string); ok && s != "" {
					expStatus = s
				}
				if res.Status != expStatus {
					t.Fatalf("status=%s want=%s code=%s msg=%s", res.Status, expStatus, res.Code, res.Message)
				}
				traceStr := toJSONStr(res.Trace)
				if res.Trace == nil {
					traceStr = toJSONStr(res)
				}
				if s, ok := expMap["mustNotContain"].(string); ok && s != "" && strings.Contains(traceStr, s) {
					t.Fatalf("trace must not contain %q", s)
				}
				if s, ok := expMap["mustContain"].(string); ok && s != "" && !strings.Contains(traceStr, s) {
					t.Fatalf("trace must contain %q, got %s", s, traceStr)
				}
				if tids := toStringSlice(expMap["taintedNodeIds"]); len(tids) > 0 && res.Trace != nil {
					taintedSet := map[string]bool{}
					for _, ev := range res.Trace["events"].([]any) {
						em := ev.(map[string]any)
						if b, _ := em["tainted"].(bool); b {
							taintedSet[fmt.Sprint(em["nodeId"])] = true
						}
					}
					for _, nid := range tids {
						if !taintedSet[nid] {
							t.Fatalf("expected node %q to be tainted", nid)
						}
					}
				}
				return

			case "catalogDowngradeCheck":
				flow, _ := raw["flow"].(map[string]any)
				overrideReg := mapToDescriptors(raw["overrideRegistry"].(map[string]any))
				cat := runrail.Catalog{}
				for k, d := range suite.FixtureRegistry.Executors {
					cat[k] = runrail.CatalogEntry{Descriptor: d}
				}
				v, err := runrail.ValidateFlow(flow, runrail.ValidateOptions{
					Catalog:  cat,
					Registry: overrideReg,
				})
				if err != nil {
					t.Fatal(err)
				}
				if v.Valid {
					t.Fatalf("expected invalid on catalog downgrade, got valid")
				}
				expCodes := toStringSlice(expMap["errorCodes"])
				if len(expCodes) == 0 {
					if c, ok := expMap["errorCode"].(string); ok && c != "" {
						expCodes = []string{c}
					}
				}
				for _, code := range expCodes {
					found := false
					for _, iss := range v.Issues {
						if iss.Code == code {
							found = true
							break
						}
					}
					if !found {
						t.Fatalf("missing expected errorCode %q in %+v", code, v.Issues)
					}
				}
				return

			case "replayHardeningCheck":
				flow, _ := raw["flow"].(map[string]any)
				scenario, _ := raw["scenario"].(string)
				if scenario == "invalidExprAndAccounting" {
					runRes := mustRun(t, flow, runrail.RunOptions{
						Registry:  suite.FixtureRegistry.Executors,
						Executors: mockExecutors(),
					})
					if runRes.Status != "Failed" || runRes.Trace == nil {
						t.Fatalf("expected Failed with trace, got %s", runRes.Status)
					}
					repOk := mustReplay(t, flow, runRes.Trace, runrail.RunOptions{Registry: suite.FixtureRegistry.Executors})
					if !repOk.DigestMatch || len(repOk.Mismatches) != 0 {
						t.Fatalf("expected clean replay, got match=%v mismatches=%+v", repOk.DigestMatch, repOk.Mismatches)
					}
					badDraft := deepCloneMap(runRes.Trace)
					badDraft["accounting"].(map[string]any)["entered"] = float64(99)
					badDraft["events"] = runrail.StripEventDigests(badDraft["events"].([]any))
					badAcct, err := runrail.FinalizeTrace(badDraft)
					if err != nil {
						t.Fatal(err)
					}
					repBad := mustReplay(t, flow, badAcct, runrail.RunOptions{Registry: suite.FixtureRegistry.Executors})
					if repBad.DigestMatch {
						t.Fatalf("expected digestMatch=false on tampered accounting")
					}
					foundAcct := false
					for _, m := range repBad.Mismatches {
						if m.NodeID == "$accounting" {
							foundAcct = true
						}
					}
					if !foundAcct {
						t.Fatalf("expected $accounting mismatch, got %+v", repBad.Mismatches)
					}
				} else if scenario == "hostSkipAndStopLevel" {
					runRes := mustRun(t, flow, runrail.RunOptions{
						Registry:          suite.FixtureRegistry.Executors,
						Executors:         mockExecutors(),
						SuspensionSecret:  []byte(suite.DefaultSuspensionSecret),
						ConsumeSuspension: newMemConsumeStore().hook,
					})
					if runRes.Status != "Partial" {
						t.Fatalf("expected Partial, got %s", runRes.Status)
					}
					forgedDraft := deepCloneMap(runRes.Trace)
					consumerEv := findEvent(forgedDraft, "consumer")
					if consumerEv == nil {
						t.Fatal("missing consumer event")
					}
					d42, _ := runrail.SHA256ValueDigest(float64(42))
					consumerEv["outcome"] = map[string]any{"kind": "Produced", "value": float64(42), "digest": d42}
					od, _ := runrail.SHA256ValueDigest(map[string]any{"consumer": float64(42)})
					forgedDraft["outputsDigest"] = od
					forgedDraft["accounting"] = map[string]any{
						"entered":  float64(2),
						"left":     float64(1),
						"dropped":  float64(1),
						"balanced": true,
						"reasons":  map[string]any{"Skipped:PredicateFalse": float64(1)},
					}
					forgedDraft["events"] = runrail.StripEventDigests(forgedDraft["events"].([]any))
					forged, err := runrail.FinalizeTrace(forgedDraft)
					if err != nil {
						t.Fatal(err)
					}
					repForged := mustReplay(t, flow, forged, runrail.RunOptions{Registry: suite.FixtureRegistry.Executors})
					if repForged.DigestMatch {
						t.Fatal("expected forged Produced host to fail replay")
					}
					foundConsumer := false
					for _, m := range repForged.Mismatches {
						if m.NodeID == "consumer" {
							foundConsumer = true
						}
					}
					if !foundConsumer {
						t.Fatalf("expected consumer mismatch, got %+v", repForged.Mismatches)
					}

					suspFlow := map[string]any{
						"id":      "r1e-stop-level",
						"version": float64(1),
						"nodes": []any{
							map[string]any{"type": "host", "id": "p0", "kind": "probe.http"},
							map[string]any{"type": "await", "id": "ask1", "schemaId": "Approval@1", "awaiting": "approval", "after": []any{"p0"}},
							map[string]any{"type": "host", "id": "act2", "kind": "service.restart"},
						},
						"edges":   []any{map[string]any{"from": "ask1", "to": "act2", "toPort": "approval"}},
						"targets": []any{"act2"},
					}
					sRun := mustRun(t, suspFlow, runrail.RunOptions{
						Registry:          suite.FixtureRegistry.Executors,
						Executors:         mockExecutors(),
						SuspensionSecret:  []byte(suite.DefaultSuspensionSecret),
						ConsumeSuspension: newMemConsumeStore().hook,
					})
					if sRun.Status != "Suspended" {
						t.Fatalf("expected Suspended, got %s", sRun.Status)
					}
					droppedDraft := deepCloneMap(sRun.Trace)
					var kept []any
					for _, e := range droppedDraft["events"].([]any) {
						if e.(map[string]any)["nodeId"] != "p0" {
							kept = append(kept, e)
						}
					}
					droppedDraft["events"] = runrail.StripEventDigests(kept)
					droppedL0, err := runrail.FinalizeTrace(droppedDraft)
					if err != nil {
						t.Fatal(err)
					}
					repDropped := mustReplay(t, suspFlow, droppedL0, runrail.RunOptions{Registry: suite.FixtureRegistry.Executors})
					if repDropped.DigestMatch {
						t.Fatal("expected dropped L0 event to fail replay")
					}
					foundP0 := false
					for _, m := range repDropped.Mismatches {
						if m.NodeID == "p0" && m.Actual == "missing_event" {
							foundP0 = true
						}
					}
					if !foundP0 {
						t.Fatalf("expected p0 missing_event mismatch, got %+v", repDropped.Mismatches)
					}
				}
				return

			case "digestLegacy":
				flow, _ := raw["flow"].(map[string]any)
				pre, err := runrail.ComputeDocumentPreimage(flow, nil, nil)
				if err != nil {
					t.Fatal(err)
				}
				dig, err := runrail.ComputeDocumentDigest(flow, nil, nil)
				if err != nil {
					t.Fatal(err)
				}
				if s, ok := expMap["documentPreimageEndsWith"].(string); ok && s != "" && !strings.HasSuffix(pre, s) {
					t.Fatalf("preimage %q does not end with %q", pre, s)
				}
				if s, ok := expMap["documentPreimageNotContains"].(string); ok && s != "" && strings.Contains(pre, s) {
					t.Fatalf("preimage %q must not contain %q", pre, s)
				}
				if s, ok := expMap["expectedDigest"].(string); ok && s != "" && dig != s {
					t.Fatalf("digest=%s want=%s", dig, s)
				}
				return

			case "traceChainVector":
				flow, _ := raw["flow"].(map[string]any)
				res := mustRun(t, flow, runrail.RunOptions{
					Registry:  suite.FixtureRegistry.Executors,
					Executors: mockExecutors(),
				})
				if res.Status != "Ok" {
					t.Fatalf("expected Ok, got %s (%s: %s)", res.Status, res.Code, res.Message)
				}
				if res.Trace["documentDigest"] != expMap["documentDigest"] {
					t.Fatalf("documentDigest=%v want=%v", res.Trace["documentDigest"], expMap["documentDigest"])
				}
				expPres := toStringSlice(expMap["eventPreimages"])
				expDigs := toStringSlice(expMap["eventDigests"])
				events := res.Trace["events"].([]any)
				prev := fmt.Sprint(res.Trace["documentDigest"])
				for i := range expDigs {
					ev := events[i].(map[string]any)
					pre, err := runrail.ComputeEventPreimage(prev, ev)
					if err != nil {
						t.Fatal(err)
					}
					if pre != expPres[i] {
						t.Fatalf("event[%d] preimage mismatch:\n  got:  %s\n  want: %s", i, pre, expPres[i])
					}
					if ev["eventDigest"] != expDigs[i] {
						t.Fatalf("event[%d] digest mismatch: got=%v want=%s", i, ev["eventDigest"], expDigs[i])
					}
					prev = expDigs[i]
				}
				if res.Trace["traceDigest"] != expMap["traceDigest"] {
					t.Fatalf("traceDigest=%v want=%v", res.Trace["traceDigest"], expMap["traceDigest"])
				}
				if vt := runrail.VerifyTrace(res.Trace); !vt.OK {
					t.Fatalf("VerifyTrace failed: %s", vt.Reason)
				}
				return

			case "traceTamper":
				flow, _ := raw["flow"].(map[string]any)
				res := mustRun(t, flow, runrail.RunOptions{
					Registry:  suite.FixtureRegistry.Executors,
					Executors: mockExecutors(),
				})
				if res.Status != "Ok" && res.Status != "Partial" {
					t.Fatalf("expected Ok/Partial, got %s", res.Status)
				}
				if vt := runrail.VerifyTrace(res.Trace); !vt.OK {
					t.Fatalf("initial VerifyTrace failed: %s", vt.Reason)
				}
				tampered := deepCloneMap(res.Trace)
				switch raw["tamper"] {
				case "removeFirstEvent":
					evs := tampered["events"].([]any)
					tampered["events"] = evs[1:]
				case "editSkipReason":
					for _, e := range tampered["events"].([]any) {
						em := e.(map[string]any)
						out := em["outcome"].(map[string]any)
						if out["kind"] == "Skipped" {
							out["reason"] = "UpstreamSkipped"
							break
						}
					}
				}
				if vt := runrail.VerifyTrace(tampered); vt.OK || vt.Code != "trace_chain_mismatch" {
					t.Fatalf("expected trace_chain_mismatch, got ok=%v code=%s", vt.OK, vt.Code)
				}
				rep := mustReplay(t, flow, tampered, runrail.RunOptions{Registry: suite.FixtureRegistry.Executors})
				if rep.DigestMatch || rep.Result.Status != "Failed" || rep.Result.Code != "trace_chain_mismatch" {
					t.Fatalf("expected replay trace_chain_mismatch, got %+v", rep)
				}
				return

			case "taintReplay":
				flow, _ := raw["flow"].(map[string]any)
				env, _ := raw["env"].(map[string]any)
				res := mustRun(t, flow, runrail.RunOptions{
					Registry:  suite.FixtureRegistry.Executors,
					Executors: mockExecutors(),
					Env:       env,
				})
				if res.Status != "Ok" {
					t.Fatalf("expected Ok, got %s (%s: %s)", res.Status, res.Code, res.Message)
				}
				if vt := runrail.VerifyTrace(res.Trace); !vt.OK {
					t.Fatalf("VerifyTrace failed: %s", vt.Reason)
				}
				var actualTainted []string
				for _, e := range res.Trace["events"].([]any) {
					em := e.(map[string]any)
					if b, _ := em["tainted"].(bool); b {
						actualTainted = append(actualTainted, fmt.Sprint(em["nodeId"]))
					}
				}
				wantTainted := toStringSlice(expMap["taintedNodeIds"])
				if !reflect.DeepEqual(actualTainted, wantTainted) {
					t.Fatalf("taintedNodeIds=%v want=%v", actualTainted, wantTainted)
				}
				rep := mustReplay(t, flow, res.Trace, runrail.RunOptions{Registry: suite.FixtureRegistry.Executors})
				if rep.DigestMatch != expMap["digestMatch"].(bool) ||
					rep.Verified != int(expMap["verified"].(float64)) ||
					rep.Unverifiable != int(expMap["unverifiable"].(float64)) ||
					rep.Mismatched != int(expMap["mismatched"].(float64)) ||
					rep.OutputsDigest != expMap["outputsDigest"].(string) ||
					!reflect.DeepEqual(rep.UnverifiableNodeIDs, toStringSlice(expMap["unverifiableNodeIds"])) {
					t.Fatalf("taintReplay mismatch: got=%+v want=%+v", rep, expMap)
				}
				return

			case "resumedChainCheck":
				flow, _ := raw["flow"].(map[string]any)
				suspSec := resolveCaseSecret(raw, "suspensionSecret", suite.DefaultSuspensionSecret)
				mem := newMemConsumeStore()
				idGen := makeCaseIDFactory(tc.ID, nil)
				first := mustRun(t, flow, runrail.RunOptions{
					Registry:          suite.FixtureRegistry.Executors,
					Executors:         mockExecutors(),
					SuspensionSecret:  suspSec,
					ConsumeSuspension: mem.hook,
					NewSuspensionID:   idGen,
				})
				if first.Status != "Suspended" {
					t.Fatalf("expected Suspended, got %s", first.Status)
				}
				for _, pe := range first.Suspension["priorEvents"].([]any) {
					if _, has := pe.(map[string]any)["eventDigest"]; has {
						t.Fatal("priorEvents must not carry eventDigest")
					}
				}
				resumed := mustRun(t, flow, runrail.RunOptions{
					Registry:          suite.FixtureRegistry.Executors,
					Executors:         mockExecutors(),
					SuspensionSecret:  suspSec,
					ConsumeSuspension: mem.hook,
					NewSuspensionID:   idGen,
					Resume:            &runrail.ResumeSpec{Suspension: first.Suspension, Answer: raw["resumeAnswer"]},
				})
				if resumed.Status != "Ok" {
					t.Fatalf("expected Ok, got %s (%s: %s)", resumed.Status, resumed.Code, resumed.Message)
				}
				if vt := runrail.VerifyTrace(resumed.Trace); !vt.OK {
					t.Fatalf("VerifyTrace failed: %s", vt.Reason)
				}
				return

			case "authzResume":
				flow, _ := raw["flow"].(map[string]any)
				scenario, _ := raw["scenario"].(string)
				suspSec := resolveCaseSecret(raw, "suspensionSecret", suite.DefaultSuspensionSecret)
				mem := newMemConsumeStore()
				idGen := makeCaseIDFactory(tc.ID, nil)
				var invoked []string
				tracked := map[string]runrail.HostExecutor{}
				for k, fn := range mockExecutors() {
					fn := fn
					tracked[k] = func(ctx runrail.HostCallContext) (any, error) {
						invoked = append(invoked, fmt.Sprint(ctx.Node["id"]))
						return fn(ctx)
					}
				}
				first := mustRun(t, flow, runrail.RunOptions{
					Registry:          suite.FixtureRegistry.Executors,
					Executors:         tracked,
					SuspensionSecret:  suspSec,
					ConsumeSuspension: mem.hook,
					NewSuspensionID:   idGen,
				})
				if first.Status != "Suspended" {
					t.Fatalf("expected Suspended, got %s", first.Status)
				}
				switch scenario {
				case "denyThenAllow":
					invoked = nil
					denied := mustRun(t, flow, runrail.RunOptions{
						Registry:          suite.FixtureRegistry.Executors,
						Executors:         tracked,
						SuspensionSecret:  suspSec,
						ConsumeSuspension: mem.hook,
						NewSuspensionID:   idGen,
						Subject:           &runrail.AuthzSubject{Type: "agent", ID: "bot-1"},
						AuthorizeResume: func(req map[string]any) (*runrail.AuthzDecision, error) {
							return &runrail.AuthzDecision{Decision: false}, nil
						},
						Resume: &runrail.ResumeSpec{Suspension: first.Suspension, Answer: raw["resumeAnswer"]},
					})
					if denied.Status != "Failed" || denied.Code != "resume_not_authorized" {
						t.Fatalf("expected Failed:resume_not_authorized, got %s:%s", denied.Status, denied.Code)
					}
					if len(invoked) != 0 {
						t.Fatalf("expected no invoked hosts on deny, got %v", invoked)
					}
					allowed := mustRun(t, flow, runrail.RunOptions{
						Registry:          suite.FixtureRegistry.Executors,
						Executors:         tracked,
						SuspensionSecret:  suspSec,
						ConsumeSuspension: mem.hook,
						NewSuspensionID:   idGen,
						Subject:           &runrail.AuthzSubject{Type: "user", ID: "alice@viaalink"},
						AuthorizeResume: func(req map[string]any) (*runrail.AuthzDecision, error) {
							return &runrail.AuthzDecision{Decision: true, Channel: "approval", PolicyVersion: "v1"}, nil
						},
						Resume: &runrail.ResumeSpec{Suspension: first.Suspension, Answer: raw["resumeAnswer"]},
					})
					if allowed.Status != "Ok" {
						t.Fatalf("expected Ok after allow, got %s:%s", allowed.Status, allowed.Code)
					}
					if !reflect.DeepEqual(invoked, []string{"restart"}) {
						t.Fatalf("expected invoked=[restart], got %v", invoked)
					}
				case "allowAndReplay":
					allowed := mustRun(t, flow, runrail.RunOptions{
						Registry:          suite.FixtureRegistry.Executors,
						Executors:         tracked,
						SuspensionSecret:  suspSec,
						ConsumeSuspension: mem.hook,
						NewSuspensionID:   idGen,
						Subject:           &runrail.AuthzSubject{Type: "user", ID: "alice@viaalink"},
						AuthorizeResume: func(req map[string]any) (*runrail.AuthzDecision, error) {
							if req["action"].(map[string]any)["name"] != "runrail.resume" {
								t.Errorf("expected action.name=runrail.resume")
							}
							return &runrail.AuthzDecision{
								Decision:      true,
								Channel:       "approval",
								PolicyVersion: "cedar-v1",
								DecisionID:    "dec-42",
							}, nil
						},
						Resume: &runrail.ResumeSpec{Suspension: first.Suspension, Answer: raw["resumeAnswer"]},
					})
					if allowed.Status != "Ok" {
						t.Fatalf("expected Ok, got %s:%s", allowed.Status, allowed.Code)
					}
					askEv := findEvent(allowed.Trace, "ask")
					wantApprover := map[string]any{
						"subject":       map[string]any{"type": "user", "id": "alice@viaalink"},
						"channel":       "approval",
						"policyVersion": "cedar-v1",
						"decisionId":    "dec-42",
					}
					if !jsonEqual(askEv["approver"], wantApprover) {
						t.Fatalf("approver mismatch: got=%v want=%v", askEv["approver"], wantApprover)
					}
					rep := mustReplay(t, flow, allowed.Trace, runrail.RunOptions{Registry: suite.FixtureRegistry.Executors})
					if !rep.DigestMatch || rep.OutputsDigest != "match" {
						t.Fatalf("replay mismatch: %+v", rep)
					}
				case "channelMismatch":
					mismatch := mustRun(t, flow, runrail.RunOptions{
						Registry:          suite.FixtureRegistry.Executors,
						Executors:         tracked,
						SuspensionSecret:  suspSec,
						ConsumeSuspension: mem.hook,
						NewSuspensionID:   idGen,
						Subject:           &runrail.AuthzSubject{Type: "user", ID: "alice@viaalink"},
						AuthorizeResume: func(req map[string]any) (*runrail.AuthzDecision, error) {
							return &runrail.AuthzDecision{Decision: true, Channel: "mobile_push"}, nil
						},
						Resume: &runrail.ResumeSpec{Suspension: first.Suspension, Answer: raw["resumeAnswer"]},
					})
					if mismatch.Status != "Failed" || mismatch.Code != "resume_channel_mismatch" {
						t.Fatalf("expected Failed:resume_channel_mismatch, got %s:%s", mismatch.Status, mismatch.Code)
					}
				}
				return

			case "authzCall":
				flow, _ := raw["flow"].(map[string]any)
				res := mustRun(t, flow, runrail.RunOptions{
					Registry:  suite.FixtureRegistry.Executors,
					Executors: mockExecutors(),
					Subject:   &runrail.AuthzSubject{Type: "agent", ID: "assistant-1"},
					AuthorizeCall: func(req map[string]any) (*runrail.AuthzDecision, error) {
						if req["action"].(map[string]any)["name"] != "runrail.call" {
							t.Errorf("expected action.name=runrail.call")
						}
						return &runrail.AuthzDecision{Decision: false}, nil
					},
				})
				if res.Status != "Partial" {
					t.Fatalf("expected Partial, got %s", res.Status)
				}
				if ok, msg := runrail.VerifyAccounting(res.Trace); !ok {
					t.Fatalf("VerifyAccounting failed: %s", msg)
				}
				if vt := runrail.VerifyTrace(res.Trace); !vt.OK {
					t.Fatalf("VerifyTrace failed: %s", vt.Reason)
				}
				s1 := findEvent(res.Trace, "step1")
				s2 := findEvent(res.Trace, "step2")
				if s1["outcome"].(map[string]any)["code"] != "policy_denied" {
					t.Fatalf("step1 expected policy_denied, got %v", s1["outcome"])
				}
				if eventOutcomeLabel(s2) != "Skipped:UpstreamFailed" {
					t.Fatalf("step2 expected Skipped:UpstreamFailed, got %s", eventOutcomeLabel(s2))
				}
				return

			case "suspensionGates":
				flow, _ := raw["flow"].(map[string]any)
				first := mustRun(t, flow, runrail.RunOptions{
					Registry:          suite.FixtureRegistry.Executors,
					Executors:         mockExecutors(),
					SuspensionSecret:  []byte(suite.DefaultSuspensionSecret),
					ConsumeSuspension: newMemConsumeStore().hook,
					NewSuspensionID:   makeCaseIDFactory(tc.ID, nil),
				})
				if first.Status != "Suspended" {
					t.Fatalf("expected Suspended, got %s", first.Status)
				}
				gates, _ := first.Suspension["gates"].([]any)
				gateNodeID, _ := expMap["gateNodeId"].(string)
				var found map[string]any
				for _, g := range gates {
					if gm, ok := g.(map[string]any); ok && gm["nodeId"] == gateNodeID {
						found = gm
						break
					}
				}
				if found == nil {
					t.Fatalf("missing gate for %q in %v", gateNodeID, gates)
				}
				if found["dynamic"] != expMap["dynamic"] {
					t.Fatalf("gate.dynamic=%v want=%v", found["dynamic"], expMap["dynamic"])
				}
				if !strings.HasPrefix(fmt.Sprint(found["shape"]), "sha256:") {
					t.Fatalf("invalid gate.shape=%v", found["shape"])
				}
				if cfgExp, ok := expMap["config"]; ok && cfgExp != nil {
					if !jsonEqual(found["config"], cfgExp) {
						t.Fatalf("gate.config=%v want=%v", found["config"], cfgExp)
					}
				}
				return

			case "executorIdentity":
				flow, _ := raw["flow"].(map[string]any)
				res := mustRun(t, flow, runrail.RunOptions{
					Registry:  suite.FixtureRegistry.Executors,
					Executors: mockExecutors(),
				})
				if res.Status != "Ok" {
					t.Fatalf("expected Ok, got %s", res.Status)
				}
				if tamperModel, _ := raw["tamperModel"].(bool); tamperModel {
					tampered := deepCloneMap(res.Trace)
					tampered["events"].([]any)[0].(map[string]any)["executor"].(map[string]any)["model"] = "gpt-fake"
					if vt := runrail.VerifyTrace(tampered); vt.OK {
						t.Fatal("expected VerifyTrace failure on tampered model")
					}
					rep := mustReplay(t, flow, tampered, runrail.RunOptions{Registry: suite.FixtureRegistry.Executors})
					if rep.DigestMatch || rep.Result.Status != "Failed" || rep.Result.Code != "trace_chain_mismatch" {
						t.Fatalf("expected trace_chain_mismatch, got %+v", rep)
					}
				} else {
					ev := findEvent(res.Trace, "call")
					execMeta, _ := ev["executor"].(map[string]any)
					if execMeta["version"] != "2.3.1" || execMeta["model"] != "qwen2.5-7b-instruct" {
						t.Fatalf("executor identity mismatch: got=%v", execMeta)
					}
					if vt := runrail.VerifyTrace(res.Trace); !vt.OK {
						t.Fatalf("VerifyTrace failed: %s", vt.Reason)
					}
				}
				return
			}

			// Common setup for remaining kinds (suspensionReuse, levelSuspension, suspensionTamper, suspendResume, standard)
			flow, _ := raw["flow"].(map[string]any)
			env, _ := raw["env"].(map[string]any)
			params, _ := raw["params"].(map[string]any)
			subflows := mapToSubflows(raw["subflows"])
			humanChannels := toStringSlice(raw["humanChannels"])

			caseReg := suite.FixtureRegistry.Executors
			if regVal, hasReg := raw["registry"]; hasReg {
				if s, ok := regVal.(string); ok && s == "omitted" {
					caseReg = nil
				} else if m, ok := regVal.(map[string]any); ok {
					caseReg = mapToDescriptors(m)
				}
			}

			var allowUnreg bool
			if vo, ok := raw["validateOptions"].(map[string]any); ok {
				allowUnreg, _ = vo["allowUnregisteredHosts"].(bool)
			}

			suspSec := resolveCaseSecret(raw, "suspensionSecret", suite.DefaultSuspensionSecret)
			resumeSuspSec := resolveCaseSecret(raw, "resumeSuspensionSecret", suite.DefaultSuspensionSecret)
			idGen := makeCaseIDFactory(tc.ID, toStringSlice(raw["suspensionIds"]))
			memConsume := newMemConsumeStore()
			var extraMu sync.Mutex
			extraCalls := 0
			incExtra := func() {
				extraMu.Lock()
				extraCalls++
				extraMu.Unlock()
			}
			var consumeSpec any = "memory"
			if cs, has := raw["consumeSuspension"]; has {
				consumeSpec = cs
			}
			caseConsumeHook := resolveConsumeHook(consumeSpec, memConsume, incExtra)
			totalConsumeCalls := func() int {
				extraMu.Lock()
				defer extraMu.Unlock()
				return memConsume.getCalls() + extraCalls
			}

			var invMu sync.Mutex
			var invokedHostIDs []string
			executorCallCounts := map[string]int{}
			tracked := map[string]runrail.HostExecutor{}
			for k, fn := range mockExecutors() {
				fn := fn
				tracked[k] = func(ctx runrail.HostCallContext) (any, error) {
					invMu.Lock()
					invokedHostIDs = append(invokedHostIDs, fmt.Sprint(ctx.Node["id"]))
					executorCallCounts[fmt.Sprint(ctx.Node["kind"])]++
					invMu.Unlock()
					return fn(ctx)
				}
			}

			validation, err := runrail.ValidateAndPlan(flow, runrail.ValidateOptions{
				Registry:               caseReg,
				Subflows:               subflows,
				Env:                    env,
				HumanChannels:          humanChannels,
				AllowUnregisteredHosts: allowUnreg,
			})
			if err != nil {
				t.Fatalf("ValidateAndPlan error: %v", err)
			}

			switch kind {
			case "suspensionReuse":
				if !validation.Valid {
					t.Fatalf("expected valid flow, got issues=%+v", validation.Issues)
				}
				first := mustRun(t, flow, runrail.RunOptions{
					Registry:          caseReg,
					Executors:         tracked,
					Subflows:          subflows,
					Env:               env,
					Params:            params,
					HumanChannels:     humanChannels,
					SuspensionSecret:  suspSec,
					ConsumeSuspension: caseConsumeHook,
					NewSuspensionID:   idGen,
				})
				if s, ok := expMap["firstRunStatus"].(string); ok && first.Status != s {
					t.Fatalf("firstRunStatus=%s want=%s", first.Status, s)
				}
				if first.Status != "Suspended" {
					t.Fatalf("expected Suspended, got %s", first.Status)
				}
				resumeSteps, _ := raw["resumeSteps"].([]any)
				expSteps, _ := expMap["steps"].([]any)
				for i, rsAny := range resumeSteps {
					step := rsAny.(map[string]any)
					if conc, ok := step["concurrent"].([]any); ok {
						var wg sync.WaitGroup
						results := make([]runrail.RunResult, len(conc))
						for j, cAny := range conc {
							j, cm := j, cAny.(map[string]any)
							cHook := caseConsumeHook
							if cs, has := cm["consumeSuspension"]; has {
								cHook = resolveConsumeHook(cs, memConsume, incExtra)
							}
							wg.Add(1)
							go func() {
								defer wg.Done()
								results[j] = mustRun(t, flow, runrail.RunOptions{
									Registry:          caseReg,
									Executors:         tracked,
									Subflows:          subflows,
									Env:               env,
									Params:            params,
									HumanChannels:     humanChannels,
									SuspensionSecret:  resumeSuspSec,
									ConsumeSuspension: cHook,
									NewSuspensionID:   idGen,
									Resume:            &runrail.ResumeSpec{Suspension: first.Suspension, Answer: cm["answer"]},
								})
							}()
						}
						wg.Wait()
						hist := map[string]int{}
						for _, r := range results {
							key := r.Status
							if r.Status == "Failed" {
								key = "Failed:" + r.Code
							}
							hist[key]++
						}
						if wantHist := toIntMap(expMap["concurrentStatuses"]); wantHist != nil && !reflect.DeepEqual(hist, wantHist) {
							t.Fatalf("concurrentStatuses=%v want=%v", hist, wantHist)
						}
						continue
					}
					sHook := caseConsumeHook
					if cs, has := step["consumeSuspension"]; has {
						sHook = resolveConsumeHook(cs, memConsume, incExtra)
					}
					res := mustRun(t, flow, runrail.RunOptions{
						Registry:          caseReg,
						Executors:         tracked,
						Subflows:          subflows,
						Env:               env,
						Params:            params,
						HumanChannels:     humanChannels,
						SuspensionSecret:  resumeSuspSec,
						ConsumeSuspension: sHook,
						NewSuspensionID:   idGen,
						Resume:            &runrail.ResumeSpec{Suspension: first.Suspension, Answer: step["answer"]},
					})
					if i < len(expSteps) {
						es := expSteps[i].(map[string]any)
						if res.Status != fmt.Sprint(es["status"]) {
							t.Fatalf("step[%d] status=%s want=%v (code=%s msg=%s)", i, res.Status, es["status"], res.Code, res.Message)
						}
						if res.Status == "Failed" && es["code"] != nil && res.Code != fmt.Sprint(es["code"]) {
							t.Fatalf("step[%d] code=%s want=%v", i, res.Code, es["code"])
						}
						if no, ok := es["nodeOutcomes"].(map[string]any); ok {
							checkNodeOutcomes(t, res.Trace, no)
						}
					}
				}
				assertCallCounts(t, &invMu, executorCallCounts, toIntMap(expMap["executorCallCounts"]))
				if cc, ok := expMap["consumeCalls"].(float64); ok && totalConsumeCalls() != int(cc) {
					t.Fatalf("consumeCalls=%d want=%d", totalConsumeCalls(), int(cc))
				}
				return

			case "levelSuspension":
				if !validation.Valid {
					t.Fatalf("expected valid flow, got issues=%+v", validation.Issues)
				}
				expSteps := expMap["steps"].([]any)
				resumeSeq, _ := raw["resumeSequence"].([]any)
				first := mustRun(t, flow, runrail.RunOptions{
					Registry:          caseReg,
					Executors:         tracked,
					Subflows:          subflows,
					Env:               env,
					Params:            params,
					HumanChannels:     humanChannels,
					SuspensionSecret:  suspSec,
					ConsumeSuspension: caseConsumeHook,
					NewSuspensionID:   idGen,
				})
				s0 := expSteps[0].(map[string]any)
				if first.Status != fmt.Sprint(s0["status"]) {
					t.Fatalf("step0 status=%s want=%v", first.Status, s0["status"])
				}
				var curSusp map[string]any
				if first.Status == "Suspended" {
					curSusp = first.Suspension
					if s0["atNodeId"] != nil && curSusp["atNodeId"] != s0["atNodeId"] {
						t.Fatalf("step0 atNodeId=%v want=%v", curSusp["atNodeId"], s0["atNodeId"])
					}
					if s0["suspensionId"] != nil && curSusp["suspensionId"] != s0["suspensionId"] {
						t.Fatalf("step0 suspensionId=%v want=%v", curSusp["suspensionId"], s0["suspensionId"])
					}
					if peWant := toStringSlice(s0["priorEventNodeIds"]); peWant != nil {
						var got []string
						for _, pe := range curSusp["priorEvents"].([]any) {
							got = append(got, fmt.Sprint(pe.(map[string]any)["nodeId"]))
						}
						sort.Strings(got)
						sort.Strings(peWant)
						if !stringSlicesEqual(got, peWant) {
							t.Fatalf("step0 priorEventNodeIds=%v want=%v", got, peWant)
						}
					}
				}
				if curSusp != nil {
					if tamper, ok := raw["tamper"].(map[string]any); ok {
						curSusp, err = applySuspensionTamper(curSusp, tamper, suspSec)
						if err != nil {
							t.Fatal(err)
						}
					}
				}
				var finalTrace map[string]any
				for i, rsAny := range resumeSeq {
					rs := rsAny.(map[string]any)
					stepRes := mustRun(t, flow, runrail.RunOptions{
						Registry:          caseReg,
						Executors:         tracked,
						Subflows:          subflows,
						Env:               env,
						Params:            params,
						HumanChannels:     humanChannels,
						SuspensionSecret:  resumeSuspSec,
						ConsumeSuspension: caseConsumeHook,
						NewSuspensionID:   idGen,
						Resume:            &runrail.ResumeSpec{Suspension: curSusp, Answer: rs["answer"]},
					})
					es := expSteps[i+1].(map[string]any)
					if stepRes.Status != fmt.Sprint(es["status"]) {
						t.Fatalf("step[%d] status=%s want=%v (code=%s msg=%s)", i+1, stepRes.Status, es["status"], stepRes.Code, stepRes.Message)
					}
					switch stepRes.Status {
					case "Suspended":
						curSusp = stepRes.Suspension
						if es["atNodeId"] != nil && curSusp["atNodeId"] != es["atNodeId"] {
							t.Fatalf("step[%d] atNodeId=%v want=%v", i+1, curSusp["atNodeId"], es["atNodeId"])
						}
						if es["suspensionId"] != nil && curSusp["suspensionId"] != es["suspensionId"] {
							t.Fatalf("step[%d] suspensionId=%v want=%v", i+1, curSusp["suspensionId"], es["suspensionId"])
						}
						if peWant := toStringSlice(es["priorEventNodeIds"]); peWant != nil {
							var got []string
							for _, pe := range curSusp["priorEvents"].([]any) {
								got = append(got, fmt.Sprint(pe.(map[string]any)["nodeId"]))
							}
							sort.Strings(got)
							sort.Strings(peWant)
							if !stringSlicesEqual(got, peWant) {
								t.Fatalf("step[%d] priorEventNodeIds=%v want=%v", i+1, got, peWant)
							}
						}
					case "Failed":
						if es["code"] != nil && stepRes.Code != fmt.Sprint(es["code"]) {
							t.Fatalf("step[%d] code=%s want=%v", i+1, stepRes.Code, es["code"])
						}
						curSusp = nil
					case "Ok":
						if es["outputs"] != nil && !jsonEqual(stepRes.Outputs, es["outputs"]) {
							t.Fatalf("step[%d] outputs=%v want=%v", i+1, stepRes.Outputs, es["outputs"])
						}
						finalTrace = stepRes.Trace
						curSusp = nil
					}
				}
				if ids, ok := expMap["traceEventSuspensionIds"].(map[string]any); ok {
					for nid, wantID := range ids {
						ev := findEvent(finalTrace, nid)
						if ev == nil || ev["suspensionId"] != wantID {
							t.Fatalf("event %q suspensionId=%v want=%v", nid, ev["suspensionId"], wantID)
						}
					}
				}
				assertCallCounts(t, &invMu, executorCallCounts, toIntMap(expMap["executorCallCounts"]))
				return

			case "suspensionTamper":
				if !validation.Valid {
					t.Fatalf("expected valid flow, got issues=%+v", validation.Issues)
				}
				first := mustRun(t, flow, runrail.RunOptions{
					Registry:          caseReg,
					Executors:         tracked,
					Subflows:          subflows,
					Env:               env,
					Params:            params,
					HumanChannels:     humanChannels,
					SuspensionSecret:  suspSec,
					ConsumeSuspension: caseConsumeHook,
					NewSuspensionID:   idGen,
				})
				if s, ok := expMap["firstRunStatus"].(string); ok && first.Status != s {
					t.Fatalf("firstRunStatus=%s want=%s", first.Status, s)
				}
				if first.Status != "Suspended" {
					t.Fatalf("expected Suspended, got %s", first.Status)
				}
				tamperMap, _ := raw["tamper"].(map[string]any)
				tampered, err := applySuspensionTamper(first.Suspension, tamperMap, suspSec)
				if err != nil {
					t.Fatal(err)
				}
				var verifyHook func(map[string]any) (bool, error)
				if v, has := raw["verifySuspensionReturns"]; has {
					ret, _ := v.(bool)
					verifyHook = func(map[string]any) (bool, error) { return ret, nil }
				}
				resumed := mustRun(t, flow, runrail.RunOptions{
					Registry:          caseReg,
					Executors:         tracked,
					Subflows:          subflows,
					Env:               env,
					Params:            params,
					HumanChannels:     humanChannels,
					SuspensionSecret:  resumeSuspSec,
					VerifySuspension:  verifyHook,
					ConsumeSuspension: caseConsumeHook,
					NewSuspensionID:   idGen,
					Resume:            &runrail.ResumeSpec{Suspension: tampered, Answer: raw["resumeAnswer"]},
				})
				if s, ok := expMap["resumeStatus"].(string); ok && resumed.Status != s {
					t.Fatalf("resumeStatus=%s want=%s (code=%s msg=%s)", resumed.Status, s, resumed.Code, resumed.Message)
				}
				if resumed.Status == "Failed" && expMap["resumeFailCode"] != nil && resumed.Code != fmt.Sprint(expMap["resumeFailCode"]) {
					t.Fatalf("resumeFailCode=%s want=%v", resumed.Code, expMap["resumeFailCode"])
				}
				assertCallCounts(t, &invMu, executorCallCounts, toIntMap(expMap["executorCallCounts"]))
				if cc, ok := expMap["consumeCalls"].(float64); ok && totalConsumeCalls() != int(cc) {
					t.Fatalf("consumeCalls=%d want=%d", totalConsumeCalls(), int(cc))
				}
				if stay, _ := expMap["suspensionStaysResumable"].(bool); stay {
					var recVerify func(map[string]any) (bool, error)
					if len(suspSec) == 0 {
						recVerify = func(map[string]any) (bool, error) { return true, nil }
					}
					recovered := mustRun(t, flow, runrail.RunOptions{
						Registry:          caseReg,
						Executors:         tracked,
						Subflows:          subflows,
						Env:               env,
						Params:            params,
						HumanChannels:     humanChannels,
						SuspensionSecret:  suspSec,
						VerifySuspension:  recVerify,
						ConsumeSuspension: caseConsumeHook,
						NewSuspensionID:   idGen,
						Resume:            &runrail.ResumeSpec{Suspension: first.Suspension, Answer: raw["resumeAnswer"]},
					})
					if recovered.Status != "Ok" {
						t.Fatalf("expected recovery Ok, got %s:%s", recovered.Status, recovered.Code)
					}
				}
				return

			case "suspendResume":
				if !validation.Valid {
					t.Fatalf("expected valid flow, got issues=%+v", validation.Issues)
				}
				var verifyHook func(map[string]any) (bool, error)
				if v, has := raw["verifySuspensionReturns"]; has {
					ret, _ := v.(bool)
					verifyHook = func(map[string]any) (bool, error) { return ret, nil }
				}
				first := mustRun(t, flow, runrail.RunOptions{
					Registry:          caseReg,
					Executors:         tracked,
					Env:               env,
					Params:            params,
					HumanChannels:     humanChannels,
					SuspensionSecret:  suspSec,
					VerifySuspension:  verifyHook,
					ConsumeSuspension: caseConsumeHook,
					NewSuspensionID:   idGen,
				})
				if first.Status != "Suspended" {
					t.Fatalf("expected Suspended, got %s", first.Status)
				}
				pinsJSON := toJSONStr(first.Suspension["pins"])
				if s, ok := expMap["pinsContain"].(string); ok && s != "" && !strings.Contains(pinsJSON, s) {
					t.Fatalf("pins %s must contain %q", pinsJSON, s)
				}
				if s, ok := expMap["pinsMustNotContain"].(string); ok && s != "" && strings.Contains(pinsJSON, s) {
					t.Fatalf("pins %s must not contain %q", pinsJSON, s)
				}
				rw := raw["resumeWith"].(map[string]any)
				mutatedFlow := deepCloneMap(flow)
				if ov, ok := rw["flowOverride"].(map[string]any); ok {
					for k, v := range ov {
						mutatedFlow[k] = v
					}
				}
				resParams := params
				if p, ok := rw["params"].(map[string]any); ok {
					resParams = p
				}
				invokedHostIDs = nil
				resumed := mustRun(t, mutatedFlow, runrail.RunOptions{
					Registry:          caseReg,
					Executors:         tracked,
					Env:               env,
					Params:            resParams,
					HumanChannels:     humanChannels,
					SuspensionSecret:  resumeSuspSec,
					VerifySuspension:  verifyHook,
					ConsumeSuspension: caseConsumeHook,
					NewSuspensionID:   idGen,
					Resume:            &runrail.ResumeSpec{Suspension: first.Suspension, Answer: rw["resumeAnswer"]},
				})
				if s, ok := expMap["resumeStatus"].(string); ok && resumed.Status != s {
					t.Fatalf("resumeStatus=%s want=%s (code=%s msg=%s)", resumed.Status, s, resumed.Code, resumed.Message)
				}
				if resumed.Status == "Failed" && expMap["resumeFailCode"] != nil && resumed.Code != fmt.Sprint(expMap["resumeFailCode"]) {
					t.Fatalf("resumeFailCode=%s want=%v", resumed.Code, expMap["resumeFailCode"])
				}
				if execWant := toStringSlice(expMap["executedNodeIds"]); execWant != nil {
					if !stringSlicesEqual(invokedHostIDs, execWant) {
						t.Fatalf("executedNodeIds=%v want=%v", invokedHostIDs, execWant)
					}
				}
				assertCallCounts(t, &invMu, executorCallCounts, toIntMap(expMap["executorCallCounts"]))
				return
			}

			// Standard case
			if validExp, hasValid := expMap["valid"].(bool); hasValid && !validExp {
				if validation.Valid {
					t.Fatalf("expected valid=false, got valid=true")
				}
				if ec, ok := expMap["errorCode"].(string); ok && ec != "" {
					found := false
					for _, iss := range validation.Issues {
						if iss.Code == ec {
							found = true
							break
						}
					}
					if !found {
						t.Fatalf("missing errorCode=%q in %+v", ec, validation.Issues)
					}
				}
				if fc, ok := expMap["firstErrorCode"].(string); ok && fc != "" {
					if len(validation.Issues) == 0 || validation.Issues[0].Code != fc {
						t.Fatalf("firstErrorCode=%q, got %+v", fc, validation.Issues)
					}
				}
				if defName, ok := expMap["issuePatternEqualsSchemaDef"].(string); ok && defName != "" {
					def, _ := flowSchemaDefs[defName].(map[string]any)
					wantPat, _ := def["pattern"].(string)
					if len(validation.Issues) == 0 || validation.Issues[0].Pattern != wantPat {
						t.Fatalf("issue.Pattern=%q want=%q", validation.Issues[0].Pattern, wantPat)
					}
				}
				if planEvenIfInvalid, _ := expMap["planAndRunEvenIfInvalid"].(bool); !planEvenIfInvalid {
					assertCallCounts(t, &invMu, executorCallCounts, toIntMap(expMap["executorCallCounts"]))
					return
				}
			} else {
				if !validation.Valid {
					t.Fatalf("expected valid=true, got issues=%+v", validation.Issues)
				}
			}

			if tc.ID == "10-resume-rejects-mutated-document-digest" {
				first := mustRun(t, flow, runrail.RunOptions{
					Registry:          suite.FixtureRegistry.Executors,
					Executors:         mockExecutors(),
					Env:               env,
					SuspensionSecret:  suspSec,
					ConsumeSuspension: caseConsumeHook,
					NewSuspensionID:   idGen,
				})
				if first.Status != "Suspended" {
					t.Fatalf("expected Suspended, got %s", first.Status)
				}
				mutated := deepCloneMap(flow)
				for _, n := range mutated["nodes"].([]any) {
					nm := n.(map[string]any)
					if nm["id"] == "apply" && nm["type"] == "host" {
						nm["timeoutMs"] = float64(9999)
					}
				}
				resumed := mustRun(t, mutated, runrail.RunOptions{
					Registry:          suite.FixtureRegistry.Executors,
					Executors:         tracked,
					Env:               env,
					HumanChannels:     humanChannels,
					SuspensionSecret:  suspSec,
					ConsumeSuspension: caseConsumeHook,
					NewSuspensionID:   idGen,
					Resume:            &runrail.ResumeSpec{Suspension: first.Suspension, Answer: map[string]any{"approved": true}},
				})
				if resumed.Status != "Failed" || resumed.Code != "document_digest_mismatch" {
					t.Fatalf("expected Failed:document_digest_mismatch, got %s:%s", resumed.Status, resumed.Code)
				}
				return
			}

			skipVal, _ := expMap["planAndRunEvenIfInvalid"].(bool)
			var standingGrants []string
			if gNode, ok := raw["grantShapeOf"].(string); ok && gNode != "" {
				shapes, err := runrail.ComputeNodeShapes(flow)
				if err != nil {
					t.Fatal(err)
				}
				standingGrants = []string{shapes[gNode]}
			}

			res := mustRun(t, flow, runrail.RunOptions{
				Registry:          caseReg,
				Executors:         tracked,
				Subflows:          subflows,
				Env:               env,
				Params:            params,
				HumanChannels:     humanChannels,
				StandingGrants:    standingGrants,
				SuspensionSecret:  suspSec,
				ConsumeSuspension: caseConsumeHook,
				NewSuspensionID:   idGen,
				Schedule:          mockScheduler,
				SkipValidation:    skipVal,
			})

			if rs, ok := expMap["runStatus"].(string); ok && rs != "" {
				if res.Status != rs {
					t.Fatalf("runStatus=%s want=%s (code=%s msg=%s)", res.Status, rs, res.Code, res.Message)
				}
				if res.Status == "Failed" && expMap["runFailCode"] != nil && res.Code != fmt.Sprint(expMap["runFailCode"]) {
					t.Fatalf("runFailCode=%s want=%v", res.Code, expMap["runFailCode"])
				}
				assertCallCounts(t, &invMu, executorCallCounts, toIntMap(expMap["executorCallCounts"]))
				return
			}

			if testAcct, _ := expMap["testTamperedAccounting"].(bool); testAcct {
				if res.Status != "Ok" {
					t.Fatalf("expected Ok, got %s", res.Status)
				}
				if ok, msg := runrail.VerifyAccounting(res.Trace); !ok {
					t.Fatalf("VerifyAccounting failed: %s", msg)
				}
				if vt := runrail.VerifyTrace(res.Trace); !vt.OK {
					t.Fatalf("VerifyTrace failed: %s", vt.Reason)
				}
				tampered := deepCloneMap(res.Trace)
				tampered["accounting"].(map[string]any)["entered"] = float64(5)
				if ok, _ := runrail.VerifyAccounting(tampered); ok {
					t.Fatal("expected VerifyAccounting to reject tampered entered count")
				}
				return
			}

			if initSt, ok := expMap["initialStatus"].(string); ok && initSt == "Suspended" {
				if res.Status != "Suspended" {
					t.Fatalf("expected initialStatus=Suspended, got %s (%s: %s)", res.Status, res.Code, res.Message)
				}
				if _, ok := res.Suspension["suspendedAt"].(string); !ok {
					t.Fatal("missing suspendedAt string")
				}
				if _, ok := res.Suspension["resumeAt"]; !ok {
					t.Fatal("missing resumeAt")
				}

				if secretStr, ok := expMap["suspensionRedactedSecret"].(string); ok && secretStr != "" {
					ser := toJSONStr(res.Suspension)
					if strings.Contains(ser, secretStr) || !strings.Contains(ser, "[REDACTED:Secret]") {
						t.Fatalf("suspension secret not properly redacted: %s", ser)
					}
					if rebind, _ := expMap["verifyResumeSecretRebind"].(bool); !rebind {
						return
					}
					ans := raw["resumeAnswer"]
					if ans == nil {
						ans = map[string]any{"approved": true}
					}
					resumed := mustRun(t, flow, runrail.RunOptions{
						Registry:          caseReg,
						Executors:         tracked,
						Env:               env,
						Params:            params,
						HumanChannels:     humanChannels,
						SuspensionSecret:  resumeSuspSec,
						ConsumeSuspension: caseConsumeHook,
						NewSuspensionID:   idGen,
						SkipValidation:    skipVal,
						Resume:            &runrail.ResumeSpec{Suspension: res.Suspension, Answer: ans},
					})
					if resumed.Status != fmt.Sprint(expMap["resumedStatus"]) {
						t.Fatalf("resumedStatus=%s want=%v", resumed.Status, expMap["resumedStatus"])
					}
					if resumed.Status == "Ok" {
						if ok, msg := runrail.VerifyAccounting(resumed.Trace); !ok {
							t.Fatalf("VerifyAccounting failed: %s", msg)
						}
						var out map[string]any
						if v, ok := resumed.Outputs["use_secret"].(map[string]any); ok {
							out = v
						} else if v, ok := resumed.Outputs["use"].(map[string]any); ok {
							out = v
						} else {
							for _, v := range resumed.Outputs {
								if m, ok := v.(map[string]any); ok {
									out = m
									break
								}
							}
						}
						if out["receivedLiveSecret"] != true {
							t.Fatalf("expected receivedLiveSecret=true, got %v", out)
						}
						tj := toJSONStr(resumed.Trace)
						if strings.Contains(tj, secretStr) || !strings.Contains(tj, "[REDACTED:Secret]") {
							t.Fatalf("resumed trace leaked secret or missed redaction")
						}
					}
					return
				}

				if aw, ok := expMap["awaiting"].(string); ok && aw != "" && res.Suspension["atNodeId"] != aw {
					t.Fatalf("atNodeId=%v want=%s", res.Suspension["atNodeId"], aw)
				}
				if iao, ok := expMap["initialAwaitOutcome"].(string); ok && iao != "" {
					ev := findEvent(res.Trace, fmt.Sprint(res.Suspension["atNodeId"]))
					if eventOutcomeLabel(ev) != iao {
						t.Fatalf("initialAwaitOutcome=%s want=%s", eventOutcomeLabel(ev), iao)
					}
				}
				pins, _ := res.Suspension["pins"].(map[string]any)
				for _, pk := range toStringSlice(expMap["pinnedKeys"]) {
					if _, has := pins[pk]; !has {
						t.Fatalf("expected pinnedKey %q in %v", pk, pins)
					}
				}
				for _, dk := range toStringSlice(expMap["droppedFromPins"]) {
					if _, has := pins[dk]; has {
						t.Fatalf("expected %q dropped from pins %v", dk, pins)
					}
				}
				if tc.ID == "43e-trust-floor-valid-with-await" || tc.ID == "48a-owner-denial-skips-gated-node" {
					gates, _ := res.Suspension["gates"].([]any)
					foundGate := false
					for _, g := range gates {
						gm, _ := g.(map[string]any)
						if gm["nodeId"] == "restart" &&
							gm["kind"] == "service.restart" &&
							gm["effectiveTrust"] == "T2" &&
							gm["port"] == "approval" &&
							strings.HasPrefix(fmt.Sprint(gm["shape"]), "sha256:") &&
							gm["dynamic"] == false {
							foundGate = true
						}
					}
					if !foundGate {
						t.Fatalf("expected gate for restart in %v", gates)
					}
				}
				if expMap["resumedStatus"] == nil {
					return
				}
				invokedHostIDs = nil
				ans := raw["resumeAnswer"]
				if ans == nil {
					ans = map[string]any{"approved": true}
				}
				resumed := mustRun(t, flow, runrail.RunOptions{
					Registry:          caseReg,
					Executors:         tracked,
					Env:               env,
					Params:            params,
					HumanChannels:     humanChannels,
					SuspensionSecret:  resumeSuspSec,
					ConsumeSuspension: caseConsumeHook,
					NewSuspensionID:   idGen,
					SkipValidation:    skipVal,
					Resume:            &runrail.ResumeSpec{Suspension: res.Suspension, Answer: ans},
				})
				if resumed.Status != fmt.Sprint(expMap["resumedStatus"]) {
					t.Fatalf("resumedStatus=%s want=%v (code=%s msg=%s)", resumed.Status, expMap["resumedStatus"], resumed.Code, resumed.Message)
				}
				if resumed.Trace != nil {
					if resumed.Status != "Failed" {
						if ok, msg := runrail.VerifyAccounting(resumed.Trace); !ok {
							t.Fatalf("VerifyAccounting failed: %s", msg)
						}
					}
					if no, ok := expMap["nodeOutcomes"].(map[string]any); ok {
						checkNodeOutcomes(t, resumed.Trace, no)
					}
					if ar, ok := expMap["accountingReasons"].(map[string]any); ok {
						if !jsonEqual(resumed.Trace["accounting"].(map[string]any)["reasons"], ar) {
							t.Fatalf("accountingReasons=%v want=%v", resumed.Trace["accounting"].(map[string]any)["reasons"], ar)
						}
					}
					if ab, _ := expMap["accountingBalanced"].(bool); ab {
						if resumed.Trace["accounting"].(map[string]any)["balanced"] != true {
							t.Fatal("expected accounting.balanced=true")
						}
					}
					if execWant := toStringSlice(expMap["executedNodeIds"]); execWant != nil {
						var prod []string
						for _, e := range resumed.Trace["events"].([]any) {
							em := e.(map[string]any)
							if em["outcome"].(map[string]any)["kind"] == "Produced" {
								prod = append(prod, fmt.Sprint(em["nodeId"]))
							}
						}
						if !reflect.DeepEqual(prod, execWant) {
							t.Fatalf("produced=%v want=%v", prod, execWant)
						}
						if len(invokedHostIDs) != 0 {
							t.Fatalf("expected 0 invoked hosts on resume, got %v", invokedHostIDs)
						}
					}
				}
				assertCallCounts(t, &invMu, executorCallCounts, toIntMap(expMap["executorCallCounts"]))
				return
			}

			if repIdent, _ := expMap["replayIdentical"].(bool); repIdent {
				if res.Status != "Ok" {
					t.Fatalf("expected Ok, got %s", res.Status)
				}
				rep := mustReplay(t, flow, res.Trace, runrail.RunOptions{
					Registry: suite.FixtureRegistry.Executors,
					Env:      env,
				})
				if !rep.DigestMatch || len(rep.Mismatches) != 0 {
					t.Fatalf("replayIdentical failed: match=%v mismatches=%+v", rep.DigestMatch, rep.Mismatches)
				}
				return
			}

			if expMap["status"] != nil && res.Status != fmt.Sprint(expMap["status"]) {
				t.Fatalf("status=%s want=%v (code=%s msg=%s)", res.Status, expMap["status"], res.Code, res.Message)
			}
			if res.Status == "Suspended" {
				if at, ok := expMap["atNodeId"].(string); ok && at != "" && res.Suspension["atNodeId"] != at {
					t.Fatalf("atNodeId=%v want=%s", res.Suspension["atNodeId"], at)
				}
				return
			}
			if res.Status == "Failed" {
				if fc, ok := expMap["failCode"].(string); ok && fc != "" && res.Code != fc {
					t.Fatalf("failCode=%s want=%s", res.Code, fc)
				}
				if c, ok := expMap["code"].(string); ok && c != "" && res.Code != c {
					t.Fatalf("code=%s want=%s", res.Code, c)
				}
				if no, ok := expMap["nodeOutcomes"].(map[string]any); ok && res.Trace != nil {
					checkNodeOutcomes(t, res.Trace, no)
				}
				if ar, ok := expMap["accountingReasons"].(map[string]any); ok && res.Trace != nil {
					if !jsonEqual(res.Trace["accounting"].(map[string]any)["reasons"], ar) {
						t.Fatalf("accountingReasons=%v want=%v", res.Trace["accounting"].(map[string]any)["reasons"], ar)
					}
				}
				assertCallCounts(t, &invMu, executorCallCounts, toIntMap(expMap["executorCallCounts"]))
				return
			}
			if res.Status != "Ok" && res.Status != "Partial" {
				return
			}

			if ok, msg := runrail.VerifyAccounting(res.Trace); !ok {
				t.Fatalf("VerifyAccounting failed: %s", msg)
			}
			if vt := runrail.VerifyTrace(res.Trace); !vt.OK {
				t.Fatalf("VerifyTrace failed: %s", vt.Reason)
			}
			if outs, ok := expMap["outputs"]; ok && outs != nil {
				if !jsonEqual(res.Outputs, outs) {
					t.Fatalf("outputs mismatch:\n  got:  %s\n  want: %s", toJSONStr(res.Outputs), toJSONStr(outs))
				}
			}
			if tp, ok := expMap["tracePaths"]; ok && tp != nil {
				var gotPaths []any
				for _, e := range res.Trace["events"].([]any) {
					gotPaths = append(gotPaths, e.(map[string]any)["path"])
				}
				if !jsonEqual(gotPaths, tp) {
					t.Fatalf("tracePaths=%s want=%s", toJSONStr(gotPaths), toJSONStr(tp))
				}
			}
			if ab, _ := expMap["accountingBalanced"].(bool); ab {
				if res.Trace["accounting"].(map[string]any)["balanced"] != true {
					t.Fatal("expected accounting.balanced=true")
				}
			}
			if ar, ok := expMap["accountingReasons"].(map[string]any); ok {
				if !jsonEqual(res.Trace["accounting"].(map[string]any)["reasons"], ar) {
					t.Fatalf("accountingReasons=%v want=%v", res.Trace["accounting"].(map[string]any)["reasons"], ar)
				}
			}
			if execWant := toStringSlice(expMap["executedNodeIds"]); execWant != nil {
				var prod []string
				for _, e := range res.Trace["events"].([]any) {
					em := e.(map[string]any)
					if em["outcome"].(map[string]any)["kind"] == "Produced" {
						prod = append(prod, fmt.Sprint(em["nodeId"]))
					}
				}
				if !stringSlicesEqual(prod, execWant) {
					t.Fatalf("executedNodeIds=%v want=%v", prod, execWant)
				}
			}
			assertCallCounts(t, &invMu, executorCallCounts, toIntMap(expMap["executorCallCounts"]))
			if no, ok := expMap["nodeOutcomes"].(map[string]any); ok {
				checkNodeOutcomes(t, res.Trace, no)
			}
			if ks, ok := expMap["keyedStatuses"].(map[string]any); ok {
				sweep, _ := res.Outputs["sweep"].([]any)
				byKey := map[string]string{}
				for _, row := range sweep {
					rm := row.(map[string]any)
					byKey[fmt.Sprint(rm["key"])] = fmt.Sprint(rm["status"])
				}
				for k, wantSt := range ks {
					if byKey[k] != fmt.Sprint(wantSt) {
						t.Fatalf("keyedStatuses[%q]=%q want=%v", k, byKey[k], wantSt)
					}
				}
			}
			if sw := toStringSlice(expMap["shortfallWhys"]); len(sw) > 0 && res.Status == "Partial" {
				var got []string
				for _, sf := range res.Shortfalls {
					got = append(got, fmt.Sprint(sf["why"]))
				}
				if !reflect.DeepEqual(got, sw) {
					t.Fatalf("shortfallWhys=%v want=%v", got, sw)
				}
			}
			if lost, _ := expMap["expectLostShortfall"].(bool); lost && res.Status == "Partial" {
				hasLost := false
				for _, sf := range res.Shortfalls {
					if b, _ := sf["lost"].(bool); b {
						hasLost = true
					}
				}
				if !hasLost {
					t.Fatal("expected lost=true in shortfalls")
				}
				hasUnacct := false
				if findings, ok := res.Trace["findings"].([]any); ok {
					for _, f := range findings {
						if f.(map[string]any)["level"] == "Unaccounted" {
							hasUnacct = true
						}
					}
				}
				if !hasUnacct {
					t.Fatal("expected Unaccounted finding in trace")
				}
			}
			if eec, ok := expMap["expectedEventCode"].(map[string]any); ok {
				for nid, wantCode := range eec {
					ev := findEvent(res.Trace, nid)
					gotCode, _ := ev["outcome"].(map[string]any)["code"].(string)
					if gotCode != fmt.Sprint(wantCode) {
						t.Fatalf("event %q code=%q want=%v", nid, gotCode, wantCode)
					}
				}
			}
			if ep, ok := expMap["expectedPlacement"].(map[string]any); ok {
				ev := findEvent(res.Trace, "gpu_step")
				if !jsonEqual(ev["placement"], ep) {
					t.Fatalf("placement=%v want=%v", ev["placement"], ep)
				}
			}
			if tr, _ := expMap["traceRedacted"].(bool); tr {
				ser := toJSONStr(res.Trace)
				if strings.Contains(ser, "sk-super-secret-value") || !strings.Contains(ser, "[REDACTED:Secret]") {
					t.Fatalf("trace not properly redacted")
				}
			}
			if lm, ok := expMap["lockMetrics"].(map[string]any); ok {
				if !jsonEqual(res.Trace["locks"], lm) {
					t.Fatalf("lockMetrics=%v want=%v", res.Trace["locks"], lm)
				}
			}
		})
	}
}
