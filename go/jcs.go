// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

// Package runrail implements RFC 8785 (JCS) canonical JSON, Merkle documentDigest,
// HMAC-SHA256 suspension authentication, and Runrail v1 (`runrail-spec/v1 R1e`)
// cryptographic primitives in pure Go.
package runrail

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
)

// CanonicalJSON serializes any JSON-compatible Go value according to RFC 8785 (JCS):
//   - No insignificant whitespace
//   - Object keys sorted by UTF-16 code unit order (not UTF-8 byte order)
//   - IEEE 754 `-0` normalized to `0`; NaN and ±Infinity rejected
//   - Exact ES6/ECMA-262 Number serialization and unescaped `<`, `>`, `&`
func CanonicalJSON(v any) (string, error) {
	var buf bytes.Buffer
	if err := writeCanonical(&buf, v); err != nil {
		return "", err
	}
	return buf.String(), nil
}

// CanonicalJSONFromBytes parses raw JSON bytes (preserving -0 via float64) and
// returns its RFC 8785 canonical JSON string.
func CanonicalJSONFromBytes(raw []byte) (string, error) {
	var v any
	dec := json.NewDecoder(bytes.NewReader(raw))
	if err := dec.Decode(&v); err != nil {
		return "", err
	}
	return CanonicalJSON(v)
}

func writeCanonical(buf *bytes.Buffer, v any) error {
	switch val := v.(type) {
	case nil:
		buf.WriteString("null")
		return nil
	case bool:
		if val {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
		return nil
	case string:
		writeJSONString(buf, val)
		return nil
	case float64:
		return writeES6Number(buf, val)
	case float32:
		return writeES6Number(buf, float64(val))
	case int:
		return writeES6Number(buf, float64(val))
	case int64:
		return writeES6Number(buf, float64(val))
	case uint64:
		return writeES6Number(buf, float64(val))
	case json.Number:
		f, err := val.Float64()
		if err != nil {
			return err
		}
		return writeES6Number(buf, f)
	case []any:
		buf.WriteByte('[')
		for i, elem := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonical(buf, elem); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
		return nil
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			return compareUTF16(keys[i], keys[j]) < 0
		})
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeJSONString(buf, k)
			buf.WriteByte(':')
			if err := writeCanonical(buf, val[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
		return nil
	default:
		// Marshal structs or typed slices through encoding/json into generic JSON types.
		raw, err := json.Marshal(v)
		if err != nil {
			return err
		}
		var generic any
		if err := json.Unmarshal(raw, &generic); err != nil {
			return err
		}
		return writeCanonical(buf, generic)
	}
}

// compareUTF16 compares two strings in UTF-16 code unit order per RFC 8785 §3.2.3.
func compareUTF16(a, b string) int {
	ua := utf16.Encode([]rune(a))
	ub := utf16.Encode([]rune(b))
	n := len(ua)
	if len(ub) < n {
		n = len(ub)
	}
	for i := 0; i < n; i++ {
		if ua[i] < ub[i] {
			return -1
		}
		if ua[i] > ub[i] {
			return 1
		}
	}
	if len(ua) < len(ub) {
		return -1
	}
	if len(ua) > len(ub) {
		return 1
	}
	return 0
}

// writeJSONString writes an RFC 8785 compliant JSON string (does NOT HTML-escape <, >, &).
func writeJSONString(buf *bytes.Buffer, s string) {
	buf.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(buf, `\u%04x`, r)
			} else {
				buf.WriteRune(r)
			}
		}
	}
	buf.WriteByte('"')
}

// writeES6Number formats an IEEE 754 float64 per RFC 8785 §3.2.2.3 / ES6 Number::toString.
func writeES6Number(buf *bytes.Buffer, f float64) error {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return errors.New("RFC 8785 JCS forbids NaN and Infinity")
	}
	if f == 0 {
		buf.WriteByte('0')
		return nil
	}
	if f < 0 {
		buf.WriteByte('-')
		f = -f
	}

	// Go's strconv.FormatFloat(..., 'e', -1, 64) uses Ryū/Grisu-equivalent shortest round-trip digits.
	expForm := strconv.FormatFloat(f, 'e', -1, 64)
	parts := strings.Split(expForm, "e")
	mantissa := strings.ReplaceAll(parts[0], ".", "")
	exp, err := strconv.Atoi(parts[1])
	if err != nil {
		return err
	}
	// ES6: n is the decimal exponent such that value = 0.<digits> * 10^n
	n := exp + 1
	k := len(mantissa)

	switch {
	case k <= n && n <= 21:
		buf.WriteString(mantissa)
		for i := 0; i < n-k; i++ {
			buf.WriteByte('0')
		}
	case 0 < n && n <= 21:
		buf.WriteString(mantissa[:n])
		buf.WriteByte('.')
		buf.WriteString(mantissa[n:])
	case -6 < n && n <= 0:
		buf.WriteString("0.")
		for i := 0; i < -n; i++ {
			buf.WriteByte('0')
		}
		buf.WriteString(mantissa)
	default:
		// Exponential notation: d.ddd e±exp (no leading zero on exponent)
		buf.WriteByte(mantissa[0])
		if k > 1 {
			buf.WriteByte('.')
			buf.WriteString(mantissa[1:])
		}
		buf.WriteByte('e')
		if exp >= 0 {
			buf.WriteByte('+')
		}
		buf.WriteString(strconv.Itoa(exp))
	}
	return nil
}
