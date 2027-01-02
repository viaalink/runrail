// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

package runrail

import (
	"fmt"
	"math"
	"reflect"
	"strconv"
	"strings"
)

// JSONLogicOperators lists every operator allowed by Runrail v1 strict JSONLogic.
var JSONLogicOperators = []string{
	"var", "missing", "==", "===", "!=", "!==", "<", "<=", ">", ">=",
	"and", "or", "!", "!!", "if", "?:", "+", "-", "*", "/", "%",
	"min", "max", "in", "cat", "merge", "all", "some", "none",
	"map", "filter", "len", "length", "substr", "obj", "join", "take",
}

var allowedOps = func() map[string]bool {
	m := make(map[string]bool, len(JSONLogicOperators))
	for _, op := range JSONLogicOperators {
		m[op] = true
	}
	return m
}()

// JSONLogicError is returned for unknown operators, multi-key objects, or non-finite arithmetic.
type JSONLogicError struct {
	Message string
}

func (e *JSONLogicError) Error() string { return e.Message }

// EvalJSONLogic evaluates a strict Runrail v1 JSONLogic expression against data.
func EvalJSONLogic(expr any, data map[string]any) (any, error) {
	if expr == nil {
		return nil, nil
	}
	switch v := expr.(type) {
	case bool, string, float64, int, int64:
		return normalizeNum(v), nil
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			val, err := EvalJSONLogic(item, data)
			if err != nil {
				return nil, err
			}
			out[i] = val
		}
		return out, nil
	case map[string]any:
		if len(v) != 1 {
			keys := make([]string, 0, len(v))
			for k := range v {
				keys = append(keys, k)
			}
			return nil, &JSONLogicError{Message: fmt.Sprintf("an operation must have exactly one key, got [%s]", strings.Join(keys, ", "))}
		}
		var op string
		var rawArgs any
		for k, val := range v {
			op = k
			rawArgs = val
		}
		if !allowedOps[op] {
			return nil, &JSONLogicError{Message: fmt.Sprintf("unknown operator '%s'", op)}
		}
		var args []any
		if arr, ok := rawArgs.([]any); ok {
			args = arr
		} else {
			args = []any{rawArgs}
		}
		evalArg := func(idx int) (any, error) {
			if idx >= len(args) {
				return nil, nil
			}
			return EvalJSONLogic(args[idx], data)
		}

		switch op {
		case "var":
			pathVal, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			var fallback any
			if len(args) > 1 {
				fallback, err = evalArg(1)
				if err != nil {
					return nil, err
				}
			}
			return resolveVar(data, pathVal, fallback), nil

		case "missing":
			const sentinel = "__RUNRAIL_MISSING__"
			out := []any{}
			for _, a := range args {
				kv, err := EvalJSONLogic(a, data)
				if err != nil {
					return nil, err
				}
				k := toString(kv)
				if resolveVar(data, k, sentinel) == sentinel {
					out = append(out, k)
				}
			}
			return out, nil

		case "==", "===":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			b, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			return jlDeepEqual(a, b), nil

		case "!=", "!==":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			b, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			return !jlDeepEqual(a, b), nil

		case "<":
			if len(args) == 3 {
				a, err := evalArg(0)
				if err != nil {
					return nil, err
				}
				b, err := evalArg(1)
				if err != nil {
					return nil, err
				}
				c, err := evalArg(2)
				if err != nil {
					return nil, err
				}
				fa, fb, fc := toFloat(a), toFloat(b), toFloat(c)
				return fa < fb && fb < fc, nil
			}
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			b, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			return toFloat(a) < toFloat(b), nil

		case "<=":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			b, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			return toFloat(a) <= toFloat(b), nil

		case ">":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			b, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			return toFloat(a) > toFloat(b), nil

		case ">=":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			b, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			return toFloat(a) >= toFloat(b), nil

		case "!":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			return !jlTruthy(a), nil

		case "!!":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			return jlTruthy(a), nil

		case "and":
			var last any = true
			for _, a := range args {
				val, err := EvalJSONLogic(a, data)
				if err != nil {
					return nil, err
				}
				last = val
				if !jlTruthy(last) {
					return last, nil
				}
			}
			return last, nil

		case "or":
			var last any = false
			for _, a := range args {
				val, err := EvalJSONLogic(a, data)
				if err != nil {
					return nil, err
				}
				last = val
				if jlTruthy(last) {
					return last, nil
				}
			}
			return last, nil

		case "if", "?:":
			for i := 0; i < len(args)-1; i += 2 {
				cond, err := EvalJSONLogic(args[i], data)
				if err != nil {
					return nil, err
				}
				if jlTruthy(cond) {
					return EvalJSONLogic(args[i+1], data)
				}
			}
			if len(args)%2 == 1 {
				return EvalJSONLogic(args[len(args)-1], data)
			}
			return nil, nil

		case "+":
			sum := 0.0
			for _, a := range args {
				val, err := EvalJSONLogic(a, data)
				if err != nil {
					return nil, err
				}
				sum += toFloat(val)
			}
			return assertFinite(sum, "+")

		case "-":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			if len(args) == 1 {
				return assertFinite(-toFloat(a), "-")
			}
			b, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			return assertFinite(toFloat(a)-toFloat(b), "-")

		case "*":
			prod := 1.0
			for _, a := range args {
				val, err := EvalJSONLogic(a, data)
				if err != nil {
					return nil, err
				}
				prod *= toFloat(val)
			}
			return assertFinite(prod, "*")

		case "/":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			b, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			denom := toFloat(b)
			if math.IsNaN(denom) || math.IsInf(denom, 0) {
				return nil, &JSONLogicError{Message: "operator '/' received non-finite denominator"}
			}
			if denom == 0 {
				return nil, nil
			}
			return assertFinite(toFloat(a)/denom, "/")

		case "%":
			a, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			b, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			denom := toFloat(b)
			if math.IsNaN(denom) || math.IsInf(denom, 0) {
				return nil, &JSONLogicError{Message: "operator '%' received non-finite denominator"}
			}
			if denom == 0 {
				return nil, nil
			}
			return assertFinite(math.Mod(toFloat(a), denom), "%")

		case "min":
			if len(args) == 0 {
				return nil, &JSONLogicError{Message: "operator 'min' requires at least one argument"}
			}
			var best float64
			for i, a := range args {
				val, err := EvalJSONLogic(a, data)
				if err != nil {
					return nil, err
				}
				f := toFloat(val)
				if i == 0 || f < best {
					best = f
				}
			}
			return assertFinite(best, "min")

		case "max":
			if len(args) == 0 {
				return nil, &JSONLogicError{Message: "operator 'max' requires at least one argument"}
			}
			var best float64
			for i, a := range args {
				val, err := EvalJSONLogic(a, data)
				if err != nil {
					return nil, err
				}
				f := toFloat(val)
				if i == 0 || f > best {
					best = f
				}
			}
			return assertFinite(best, "max")

		case "in":
			needle, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			haystack, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			if s, ok := haystack.(string); ok {
				return strings.Contains(s, toString(needle)), nil
			}
			if arr, ok := haystack.([]any); ok {
				for _, x := range arr {
					if jlDeepEqual(x, needle) {
						return true, nil
					}
				}
			}
			return false, nil

		case "cat":
			var sb strings.Builder
			for _, a := range args {
				val, err := EvalJSONLogic(a, data)
				if err != nil {
					return nil, err
				}
				if val != nil {
					sb.WriteString(toString(val))
				}
			}
			return sb.String(), nil

		case "merge":
			out := []any{}
			for _, a := range args {
				val, err := EvalJSONLogic(a, data)
				if err != nil {
					return nil, err
				}
				if arr, ok := val.([]any); ok {
					out = append(out, arr...)
				} else {
					out = append(out, val)
				}
			}
			return out, nil

		case "len", "length":
			val, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			switch tv := val.(type) {
			case string:
				return float64(len([]rune(tv))), nil
			case []any:
				return float64(len(tv)), nil
			case map[string]any:
				return float64(len(tv)), nil
			default:
				return float64(0), nil
			}

		case "substr":
			sVal, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			startVal, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			runes := []rune(toStringOrEmpty(sVal))
			start := int(toFloat(startVal))
			if start < 0 {
				start = len(runes) + start
			}
			if start < 0 {
				start = 0
			}
			if start > len(runes) {
				return "", nil
			}
			if len(args) > 2 {
				lenVal, err := evalArg(2)
				if err != nil {
					return nil, err
				}
				l := int(toFloat(lenVal))
				if l < 0 {
					end := len(runes) + l
					if end < start {
						return "", nil
					}
					return string(runes[start:end]), nil
				}
				end := start + l
				if end > len(runes) {
					end = len(runes)
				}
				return string(runes[start:end]), nil
			}
			return string(runes[start:]), nil

		case "all":
			arrVal, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			arr, ok := arrVal.([]any)
			if !ok || len(arr) == 0 {
				return false, nil
			}
			for _, item := range arr {
				res, err := EvalJSONLogic(argOrNil(args, 1), itemScope(item))
				if err != nil {
					return nil, err
				}
				if !jlTruthy(res) {
					return false, nil
				}
			}
			return true, nil

		case "some":
			arrVal, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			arr, ok := arrVal.([]any)
			if !ok {
				return false, nil
			}
			for _, item := range arr {
				res, err := EvalJSONLogic(argOrNil(args, 1), itemScope(item))
				if err != nil {
					return nil, err
				}
				if jlTruthy(res) {
					return true, nil
				}
			}
			return false, nil

		case "none":
			arrVal, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			arr, ok := arrVal.([]any)
			if !ok {
				return true, nil
			}
			for _, item := range arr {
				res, err := EvalJSONLogic(argOrNil(args, 1), itemScope(item))
				if err != nil {
					return nil, err
				}
				if jlTruthy(res) {
					return false, nil
				}
			}
			return true, nil

		case "map":
			arrVal, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			arr, ok := arrVal.([]any)
			if !ok {
				return []any{}, nil
			}
			out := make([]any, len(arr))
			for i, item := range arr {
				res, err := EvalJSONLogic(argOrNil(args, 1), itemScope(item))
				if err != nil {
					return nil, err
				}
				out[i] = res
			}
			return out, nil

		case "filter":
			arrVal, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			arr, ok := arrVal.([]any)
			if !ok {
				return []any{}, nil
			}
			out := []any{}
			for _, item := range arr {
				res, err := EvalJSONLogic(argOrNil(args, 1), itemScope(item))
				if err != nil {
					return nil, err
				}
				if jlTruthy(res) {
					out = append(out, item)
				}
			}
			return out, nil

		case "obj":
			spec, ok := args[0].(map[string]any)
			if !ok || spec == nil {
				return nil, &JSONLogicError{Message: "obj takes one object of key to rule"}
			}
			out := make(map[string]any, len(spec))
			for k, rule := range spec {
				val, err := EvalJSONLogic(rule, data)
				if err != nil {
					return nil, err
				}
				out[k] = val
			}
			return out, nil

		case "join":
			arrVal, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			sepVal, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			arr, ok := arrVal.([]any)
			if !ok {
				return "", nil
			}
			sep := toStringOrEmpty(sepVal)
			parts := make([]string, len(arr))
			for i, x := range arr {
				parts[i] = toStringOrEmpty(x)
			}
			return strings.Join(parts, sep), nil

		case "take":
			arrVal, err := evalArg(0)
			if err != nil {
				return nil, err
			}
			nVal, err := evalArg(1)
			if err != nil {
				return nil, err
			}
			arr, ok := arrVal.([]any)
			if !ok {
				return []any{}, nil
			}
			n := int(math.Floor(toFloat(nVal)))
			if n < 0 {
				n = 0
			}
			if n > len(arr) {
				n = len(arr)
			}
			out := make([]any, n)
			copy(out, arr[:n])
			return out, nil
		}
	}
	return nil, &JSONLogicError{Message: fmt.Sprintf("unsupported expression type %T", expr)}
}

// EvalPredicate evaluates a JSONLogic expression and coerces the result to bool.
func EvalPredicate(expr any, data map[string]any) (bool, error) {
	v, err := EvalJSONLogic(expr, data)
	if err != nil {
		return false, err
	}
	return jlTruthy(v), nil
}

func resolveVar(data map[string]any, pathSpec any, fallback any) any {
	if pathSpec == nil || pathSpec == "" {
		if data == nil {
			return fallback
		}
		if raw, ok := data["__item__"]; ok && len(data) == 1 {
			return raw
		}
		return data
	}
	parts := strings.Split(toString(pathSpec), ".")
	var cur any = data
	for _, part := range parts {
		switch c := cur.(type) {
		case map[string]any:
			val, exists := c[part]
			if !exists {
				return fallback
			}
			cur = val
		case []any:
			idx, err := strconv.Atoi(part)
			if err != nil || idx < 0 || idx >= len(c) {
				return fallback
			}
			cur = c[idx]
		default:
			return fallback
		}
	}
	return cur
}

func itemScope(item any) map[string]any {
	if m, ok := item.(map[string]any); ok {
		return m
	}
	return map[string]any{"__item__": item}
}

func argOrNil(args []any, idx int) any {
	if idx < len(args) {
		return args[idx]
	}
	return nil
}

func assertFinite(n float64, op string) (float64, error) {
	if math.IsNaN(n) || math.IsInf(n, 0) {
		return 0, &JSONLogicError{Message: fmt.Sprintf("operator '%s' produced non-finite number (%v)", op, n)}
	}
	if n == 0 {
		return 0, nil
	}
	return n, nil
}

func normalizeNum(v any) any {
	switch n := v.(type) {
	case int:
		return float64(n)
	case int64:
		return float64(n)
	default:
		return v
	}
}

func jlTruthy(v any) bool {
	if v == nil {
		return false
	}
	switch x := v.(type) {
	case bool:
		return x
	case float64:
		return x != 0 && !math.IsNaN(x)
	case int:
		return x != 0
	case string:
		return len(x) > 0
	case []any:
		return len(x) > 0
	case map[string]any:
		return true
	default:
		return true
	}
}

func jlDeepEqual(a, b any) bool {
	return reflect.DeepEqual(normalizeNum(a), normalizeNum(b))
}

func toFloat(v any) float64 {
	if v == nil {
		return 0
	}
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case bool:
		if x {
			return 1
		}
		return 0
	case string:
		if strings.TrimSpace(x) == "" {
			return 0
		}
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err != nil {
			return math.NaN()
		}
		return f
	default:
		return math.NaN()
	}
}

func toString(v any) string {
	if v == nil {
		return "null"
	}
	switch x := v.(type) {
	case string:
		return x
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		if s, err := CanonicalJSON(x); err == nil {
			return s
		}
		return strconv.FormatFloat(x, 'g', -1, 64)
	case int:
		return strconv.Itoa(x)
	default:
		return fmt.Sprintf("%v", v)
	}
}

func toStringOrEmpty(v any) string {
	if v == nil {
		return ""
	}
	return toString(v)
}
