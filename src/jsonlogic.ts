import type { JsonLogicExpr, JsonValue } from "./types.ts";

function resolveVar(data: unknown, pathSpec: unknown, fallback: JsonValue = null): JsonValue {
  if (pathSpec === "" || pathSpec === null || pathSpec === undefined) {
    return (data as JsonValue) ?? fallback;
  }
  const path = String(pathSpec).split(".");
  let cur: unknown = data;
  for (const part of path) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return fallback;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur === undefined ? fallback : (cur as JsonValue);
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return Boolean(v);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    return ka.every((k) =>
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

const OPERATORS = new Set([
  "var", "missing", "==", "===", "!=", "!==", "<", "<=", ">", ">=",
  "and", "or", "!", "!!", "if", "?:", "+", "-", "*", "/", "%",
  "in", "cat", "merge", "all", "some", "none", "len", "substr",
]);

/**
 * Pure, side-effect-free JSONLogic evaluator.
 * Also supports structured template objects (e.g. `{ count: { "+": [{ var: "st.count" }, 1] } }`)
 * where object keys that are NOT JSONLogic operators evaluate their values recursively.
 */
export function evalJsonLogic(expr: JsonLogicExpr, data: Record<string, unknown>): JsonValue {
  if (expr === null || typeof expr !== "object") {
    return expr;
  }
  if (Array.isArray(expr)) {
    return expr.map((item) => evalJsonLogic(item, data));
  }

  const entries = Object.entries(expr);
  if (entries.length === 1) {
    const [op, rawArgs] = entries[0]!;
    if (OPERATORS.has(op)) {
      const args = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
      const evalArg = (idx: number): JsonValue => evalJsonLogic(args[idx] ?? null, data);

      switch (op) {
        case "var": {
          const pathVal = evalArg(0);
          const fallback = args.length > 1 ? evalArg(1) : null;
          return resolveVar(data, pathVal, fallback);
        }
        case "missing": {
          const keys = args.map((a) => String(evalJsonLogic(a, data)));
          return keys.filter((k) => resolveVar(data, k, "__REFLOW_MISSING__") === "__REFLOW_MISSING__");
        }
        case "==":
        case "===":
          return deepEqual(evalArg(0), evalArg(1));
        case "!=":
        case "!==":
          return !deepEqual(evalArg(0), evalArg(1));
        case "<": {
          if (args.length === 3) {
            const a = Number(evalArg(0));
            const b = Number(evalArg(1));
            const c = Number(evalArg(2));
            return a < b && b < c;
          }
          return Number(evalArg(0)) < Number(evalArg(1));
        }
        case "<=":
          return Number(evalArg(0)) <= Number(evalArg(1));
        case ">":
          return Number(evalArg(0)) > Number(evalArg(1));
        case ">=":
          return Number(evalArg(0)) >= Number(evalArg(1));
        case "!":
          return !truthy(evalArg(0));
        case "!!":
          return truthy(evalArg(0));
        case "and": {
          let last: JsonValue = true;
          for (const a of args) {
            last = evalJsonLogic(a, data);
            if (!truthy(last)) return last;
          }
          return last;
        }
        case "or": {
          let last: JsonValue = false;
          for (const a of args) {
            last = evalJsonLogic(a, data);
            if (truthy(last)) return last;
          }
          return last;
        }
        case "if":
        case "?:": {
          for (let i = 0; i < args.length - 1; i += 2) {
            if (truthy(evalJsonLogic(args[i]!, data))) {
              return evalJsonLogic(args[i + 1]!, data);
            }
          }
          return args.length % 2 === 1 ? evalJsonLogic(args[args.length - 1]!, data) : null;
        }
        case "+":
          return args.reduce<number>((sum, a) => sum + Number(evalJsonLogic(a, data)), 0);
        case "-":
          if (args.length === 1) return -Number(evalArg(0));
          return Number(evalArg(0)) - Number(evalArg(1));
        case "*":
          return args.reduce<number>((prod, a) => prod * Number(evalJsonLogic(a, data)), 1);
        case "/": {
          const denom = Number(evalArg(1));
          return denom === 0 ? null : Number(evalArg(0)) / denom;
        }
        case "%": {
          const denom = Number(evalArg(1));
          return denom === 0 ? null : Number(evalArg(0)) % denom;
        }
        case "in": {
          const needle = evalArg(0);
          const haystack = evalArg(1);
          if (typeof haystack === "string") return haystack.includes(String(needle));
          if (Array.isArray(haystack)) return haystack.some((x) => deepEqual(x, needle));
          return false;
        }
        case "cat":
          return args.map((a) => String(evalJsonLogic(a, data) ?? "")).join("");
        case "merge":
          return args.flatMap((a) => {
            const v = evalJsonLogic(a, data);
            return Array.isArray(v) ? v : [v];
          });
        case "len": {
          const v = evalArg(0);
          if (typeof v === "string" || Array.isArray(v)) return v.length;
          if (v && typeof v === "object") return Object.keys(v).length;
          return 0;
        }
        case "substr": {
          const s = String(evalArg(0) ?? "");
          const start = Number(evalArg(1) ?? 0);
          const len = args.length > 2 ? Number(evalArg(2)) : undefined;
          return len === undefined ? s.slice(start) : s.slice(start, start + len);
        }
        case "all": {
          const arr = evalArg(0);
          if (!Array.isArray(arr) || arr.length === 0) return false;
          return arr.every((item) => truthy(evalJsonLogic(args[1] ?? null, item as Record<string, unknown>)));
        }
        case "some": {
          const arr = evalArg(0);
          if (!Array.isArray(arr)) return false;
          return arr.some((item) => truthy(evalJsonLogic(args[1] ?? null, item as Record<string, unknown>)));
        }
        case "none": {
          const arr = evalArg(0);
          if (!Array.isArray(arr)) return true;
          return arr.every((item) => !truthy(evalJsonLogic(args[1] ?? null, item as Record<string, unknown>)));
        }
      }
    }
  }

  // Structured object template: recursively evaluate every property
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of entries) {
    out[k] = evalJsonLogic(v, data);
  }
  return out;
}

export function evalPredicate(expr: JsonLogicExpr, data: Record<string, unknown>): boolean {
  return truthy(evalJsonLogic(expr, data));
}
