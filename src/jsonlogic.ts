// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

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
    if (!Object.hasOwn(cur, part)) {
      return fallback;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur === undefined ? fallback : (cur as JsonValue);
}

function assertFiniteNumber(n: number, op: string): number {
  if (!Number.isFinite(n)) {
    throw new JsonLogicError(`operator '${op}' produced non-finite number (${String(n)})`);
  }
  return n;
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

export const JSONLOGIC_OPERATORS = [
  "var", "missing", "==", "===", "!=", "!==", "<", "<=", ">", ">=",
  "and", "or", "!", "!!", "if", "?:", "+", "-", "*", "/", "%",
  "min", "max", "in", "cat", "merge", "all", "some", "none",
  "map", "filter", "len", "length", "substr", "obj", "join", "take",
] as const;

const OPERATORS = new Set<string>(JSONLOGIC_OPERATORS);

export class JsonLogicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonLogicError";
  }
}

/**
 * Pure, side-effect-free strict JSONLogic evaluator aligned with `com.viaalink.runrail`.
 * Unknown operators and multi-key objects throw `JsonLogicError`.
 * Use `{"obj": {"k": <rule>, ...}}` to construct structured records explicitly.
 */
export function evalJsonLogic(expr: JsonLogicExpr, data: Record<string, unknown>): JsonValue {
  if (expr === null || typeof expr !== "object") {
    return expr;
  }
  if (Array.isArray(expr)) {
    return expr.map((item) => evalJsonLogic(item, data));
  }

  const entries = Object.entries(expr);
  if (entries.length !== 1) {
    throw new JsonLogicError(`an operation must have exactly one key, got [${Object.keys(expr).join(", ")}]`);
  }
  const [op, rawArgs] = entries[0]!;
  if (!OPERATORS.has(op)) {
    throw new JsonLogicError(`unknown operator '${op}'`);
  }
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
      return keys.filter((k) => resolveVar(data, k, "__RUNRAIL_MISSING__") === "__RUNRAIL_MISSING__");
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
      return assertFiniteNumber(
        args.reduce<number>((sum, a) => sum + Number(evalJsonLogic(a, data)), 0),
        "+",
      );
    case "-":
      if (args.length === 1) return assertFiniteNumber(-Number(evalArg(0)), "-");
      return assertFiniteNumber(Number(evalArg(0)) - Number(evalArg(1)), "-");
    case "*":
      return assertFiniteNumber(
        args.reduce<number>((prod, a) => prod * Number(evalJsonLogic(a, data)), 1),
        "*",
      );
    case "/": {
      const denom = Number(evalArg(1));
      if (!Number.isFinite(denom)) throw new JsonLogicError("operator '/' received non-finite denominator");
      return denom === 0 ? null : assertFiniteNumber(Number(evalArg(0)) / denom, "/");
    }
    case "%": {
      const denom = Number(evalArg(1));
      if (!Number.isFinite(denom)) throw new JsonLogicError("operator '%' received non-finite denominator");
      return denom === 0 ? null : assertFiniteNumber(Number(evalArg(0)) % denom, "%");
    }
    case "min":
      if (args.length === 0) throw new JsonLogicError("operator 'min' requires at least one argument");
      return assertFiniteNumber(Math.min(...args.map((a) => Number(evalJsonLogic(a, data)))), "min");
    case "max":
      if (args.length === 0) throw new JsonLogicError("operator 'max' requires at least one argument");
      return assertFiniteNumber(Math.max(...args.map((a) => Number(evalJsonLogic(a, data)))), "max");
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
    case "len":
    case "length": {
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
    case "map": {
      const arr = evalArg(0);
      if (!Array.isArray(arr)) return [];
      return arr.map((item) => evalJsonLogic(args[1] ?? null, item as Record<string, unknown>));
    }
    case "filter": {
      const arr = evalArg(0);
      if (!Array.isArray(arr)) return [];
      return arr.filter((item) => truthy(evalJsonLogic(args[1] ?? null, item as Record<string, unknown>)));
    }
    case "obj": {
      const spec = args[0];
      if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
        throw new JsonLogicError("obj takes one object of key to rule");
      }
      const out: Record<string, JsonValue> = {};
      for (const [k, rule] of Object.entries(spec)) {
        Object.defineProperty(out, k, {
          value: evalJsonLogic(rule as JsonLogicExpr, data),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    case "join": {
      const arr = evalArg(0);
      const sep = String(evalArg(1) ?? "");
      if (!Array.isArray(arr)) return "";
      return arr.map((x) => String(x ?? "")).join(sep);
    }
    case "take": {
      const arr = evalArg(0);
      const n = Math.max(0, Math.floor(Number(evalArg(1) ?? 0)));
      if (!Array.isArray(arr)) return [];
      return arr.slice(0, n);
    }
    default:
      throw new JsonLogicError(`unknown operator '${op}'`);
  }
}

export function evalPredicate(expr: JsonLogicExpr, data: Record<string, unknown>): boolean {
  return truthy(evalJsonLogic(expr, data));
}
