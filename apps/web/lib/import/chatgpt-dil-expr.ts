/**
 * Safe parser, static evaluator, and OpenUI Lang compiler for the small subset
 * of JS expressions found inside ChatGPT DIL `{@body ...}` and `{...}` blocks.
 * Never invokes eval or new Function.
 */

export type ExprNode =
  | { type: "num"; value: number }
  | { type: "str"; value: string }
  | { type: "bool"; value: boolean }
  | { type: "null" }
  | { type: "ident"; name: string }
  | { type: "array"; elements: ExprNode[] }
  | { type: "object"; entries: { key: string; value: ExprNode }[] }
  | { type: "template"; parts: (string | ExprNode)[] }
  | { type: "unary"; op: "!" | "-" | "+" | "typeof"; arg: ExprNode }
  | { type: "binary"; op: string; left: ExprNode; right: ExprNode }
  | { type: "ternary"; cond: ExprNode; then: ExprNode; else: ExprNode }
  | { type: "member"; object: ExprNode; property: string; computed: false }
  | { type: "member"; object: ExprNode; property: ExprNode; computed: true }
  | { type: "call"; callee: ExprNode; args: ExprNode[] }
  | { type: "arrow"; params: string[]; body: ExprNode };

type TokenKind = "num" | "str" | "tpl" | "ident" | "op" | "punc" | "eof";
interface Token {
  kind: TokenKind;
  value: string;
  tplParts?: (string | string[])[];
}

const MULTI_OPS = [
  "===", "!==", "=>", "??", "&&", "||", "<=", ">=", "==", "!=", "...",
];

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;

  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // Single-line comment
    if (ch === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    // Number (including leading dot like .15)
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(src[i + 1]))) {
      const start = i;
      if (ch === ".") i++;
      while (i < n && /[0-9_]/.test(src[i])) i++;
      if (src[i] === "." && /[0-9]/.test(src[i + 1] ?? "")) {
        i++;
        while (i < n && /[0-9_]/.test(src[i])) i++;
      }
      if (src[i] === "e" || src[i] === "E") {
        i++;
        if (src[i] === "+" || src[i] === "-") i++;
        while (i < n && /[0-9]/.test(src[i])) i++;
      }
      tokens.push({ kind: "num", value: src.slice(start, i).replace(/_/g, "") });
      continue;
    }
    // Quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let out = "";
      while (i < n && src[i] !== quote) {
        if (src[i] === "\\" && i + 1 < n) {
          i++;
          const esc = src[i];
          if (esc === "n") out += "\n";
          else if (esc === "t") out += "\t";
          else if (esc === "r") out += "\r";
          else if (esc === "u" && /^[0-9a-fA-F]{4}/.test(src.slice(i + 1, i + 5))) {
            out += String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16));
            i += 4;
          } else out += esc;
          i++;
        } else {
          out += src[i++];
        }
      }
      if (i < n) i++;
      tokens.push({ kind: "str", value: out });
      continue;
    }
    // Template literal
    if (ch === "`") {
      i++;
      const parts: (string | string[])[] = [];
      let lit = "";
      while (i < n && src[i] !== "`") {
        if (src[i] === "\\" && i + 1 < n) {
          i++;
          const esc = src[i];
          lit += esc === "n" ? "\n" : esc === "t" ? "\t" : esc;
          i++;
        } else if (src[i] === "$" && src[i + 1] === "{") {
          if (lit) {
            parts.push(lit);
            lit = "";
          }
          i += 2;
          const exprStart = i;
          let depth = 1;
          while (i < n && depth > 0) {
            if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
              const q = src[i++];
              while (i < n && src[i] !== q) {
                if (src[i] === "\\") i++;
                i++;
              }
              if (i < n) i++;
            } else if (src[i] === "{") {
              depth++;
              i++;
            } else if (src[i] === "}") {
              depth--;
              if (depth > 0) i++;
            } else {
              i++;
            }
          }
          parts.push([src.slice(exprStart, i)]);
          if (i < n && src[i] === "}") i++;
        } else {
          lit += src[i++];
        }
      }
      if (lit) parts.push(lit);
      if (i < n && src[i] === "`") i++;
      tokens.push({ kind: "tpl", value: "", tplParts: parts });
      continue;
    }
    // Identifier
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i++;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      tokens.push({ kind: "ident", value: src.slice(start, i) });
      continue;
    }
    // Multi-char operators
    const multi = MULTI_OPS.find((op) => src.startsWith(op, i));
    if (multi) {
      tokens.push({ kind: "op", value: multi });
      i += multi.length;
      continue;
    }
    if ("+-*/%<>!=?&|:".includes(ch)) {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }
    if ("()[]{},.;".includes(ch)) {
      tokens.push({ kind: "punc", value: ch });
      i++;
      continue;
    }
    // Unknown char — stop cleanly
    throw new Error(`Unexpected char '${ch}'`);
  }
  tokens.push({ kind: "eof", value: "" });
  return tokens;
}

class ExprParser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? { kind: "eof", value: "" };
  }
  private next(): Token {
    return this.tokens[this.pos++] ?? { kind: "eof", value: "" };
  }
  private match(kind: TokenKind, value?: string): boolean {
    const t = this.peek();
    if (t.kind === kind && (value === undefined || t.value === value)) {
      this.pos++;
      return true;
    }
    return false;
  }

  parse(): ExprNode {
    const expr = this.parseArrowOrTernary();
    return expr;
  }

  private parseArrowOrTernary(): ExprNode {
    // Single param arrow: `x => expr`
    if (this.peek().kind === "ident" && this.peek(1).kind === "op" && this.peek(1).value === "=>") {
      const param = this.next().value;
      this.next(); // =>
      return { type: "arrow", params: [param], body: this.parseArrowOrTernary() };
    }
    // Paren params arrow: `(a, b) => expr`
    if (this.peek().kind === "punc" && this.peek().value === "(") {
      const saved = this.pos;
      this.next();
      const params: string[] = [];
      let valid = true;
      if (!this.match("punc", ")")) {
        while (true) {
          if (this.peek().kind === "ident") {
            params.push(this.next().value);
            if (this.match("punc", ",")) continue;
            if (this.match("punc", ")")) break;
          }
          valid = false;
          break;
        }
      }
      if (valid && this.match("op", "=>")) {
        return { type: "arrow", params, body: this.parseArrowOrTernary() };
      }
      this.pos = saved;
    }
    return this.parseTernary();
  }

  private parseTernary(): ExprNode {
    const cond = this.parseNullishOr();
    if (this.match("op", "?")) {
      const thenBranch = this.parseArrowOrTernary();
      if (!this.match("op", ":")) throw new Error("Expected ':' in ternary");
      const elseBranch = this.parseArrowOrTernary();
      return { type: "ternary", cond, then: thenBranch, else: elseBranch };
    }
    return cond;
  }

  private parseNullishOr(): ExprNode {
    let left = this.parseAnd();
    while (this.peek().kind === "op" && (this.peek().value === "||" || this.peek().value === "??")) {
      const op = this.next().value;
      left = { type: "binary", op, left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): ExprNode {
    let left = this.parseEquality();
    while (this.peek().kind === "op" && this.peek().value === "&&") {
      const op = this.next().value;
      left = { type: "binary", op, left, right: this.parseEquality() };
    }
    return left;
  }

  private parseEquality(): ExprNode {
    let left = this.parseCompare();
    while (
      this.peek().kind === "op" &&
      (this.peek().value === "===" ||
        this.peek().value === "!==" ||
        this.peek().value === "==" ||
        this.peek().value === "!=")
    ) {
      const op = this.next().value;
      left = { type: "binary", op, left, right: this.parseCompare() };
    }
    return left;
  }

  private parseCompare(): ExprNode {
    let left = this.parseAdditive();
    while (
      this.peek().kind === "op" &&
      (this.peek().value === "<" ||
        this.peek().value === ">" ||
        this.peek().value === "<=" ||
        this.peek().value === ">=")
    ) {
      const op = this.next().value;
      left = { type: "binary", op, left, right: this.parseAdditive() };
    }
    return left;
  }

  private parseAdditive(): ExprNode {
    let left = this.parseMultiplicative();
    while (this.peek().kind === "op" && (this.peek().value === "+" || this.peek().value === "-")) {
      const op = this.next().value;
      left = { type: "binary", op, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  private parseMultiplicative(): ExprNode {
    let left = this.parseUnary();
    while (
      this.peek().kind === "op" &&
      (this.peek().value === "*" || this.peek().value === "/" || this.peek().value === "%")
    ) {
      const op = this.next().value;
      left = { type: "binary", op, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): ExprNode {
    const t = this.peek();
    if (t.kind === "op" && (t.value === "!" || t.value === "-" || t.value === "+")) {
      this.next();
      return { type: "unary", op: t.value, arg: this.parseUnary() };
    }
    if (t.kind === "ident" && t.value === "typeof") {
      this.next();
      return { type: "unary", op: "typeof", arg: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): ExprNode {
    let expr = this.parsePrimary();
    while (true) {
      if (this.match("punc", ".")) {
        const prop = this.next();
        if (prop.kind !== "ident") throw new Error("Expected property name");
        expr = { type: "member", object: expr, property: prop.value, computed: false };
      } else if (this.match("punc", "[")) {
        const idx = this.parseArrowOrTernary();
        if (!this.match("punc", "]")) throw new Error("Expected ']'");
        expr = { type: "member", object: expr, property: idx, computed: true };
      } else if (this.match("punc", "(")) {
        const args: ExprNode[] = [];
        if (!this.match("punc", ")")) {
          while (true) {
            args.push(this.parseArrowOrTernary());
            if (this.match("punc", ",")) {
              if (this.match("punc", ")")) break;
              continue;
            }
            if (!this.match("punc", ")")) throw new Error("Expected ')'");
            break;
          }
        }
        expr = { type: "call", callee: expr, args };
      } else {
        break;
      }
    }
    return expr;
  }

  private parsePrimary(): ExprNode {
    const t = this.peek();
    if (t.kind === "num") {
      this.next();
      return { type: "num", value: Number(t.value) };
    }
    if (t.kind === "str") {
      this.next();
      return { type: "str", value: t.value };
    }
    if (t.kind === "tpl") {
      this.next();
      const parts: (string | ExprNode)[] = [];
      for (const p of t.tplParts ?? []) {
        if (typeof p === "string") parts.push(p);
        else {
          const parsed = parseExpression(p[0]);
          if (!parsed) throw new Error("Invalid template expression");
          parts.push(parsed);
        }
      }
      return { type: "template", parts };
    }
    if (t.kind === "ident") {
      this.next();
      if (t.value === "true") return { type: "bool", value: true };
      if (t.value === "false") return { type: "bool", value: false };
      if (t.value === "null" || t.value === "undefined") return { type: "null" };
      return { type: "ident", name: t.value };
    }
    if (this.match("punc", "(")) {
      const inner = this.parseArrowOrTernary();
      if (!this.match("punc", ")")) throw new Error("Expected ')'");
      return inner;
    }
    if (this.match("punc", "[")) {
      const elements: ExprNode[] = [];
      if (!this.match("punc", "]")) {
        while (true) {
          if (this.match("op", "...")) {
            elements.push(this.parseArrowOrTernary());
          } else {
            elements.push(this.parseArrowOrTernary());
          }
          if (this.match("punc", ",")) {
            if (this.match("punc", "]")) break;
            continue;
          }
          if (!this.match("punc", "]")) throw new Error("Expected ']'");
          break;
        }
      }
      return { type: "array", elements };
    }
    if (this.match("punc", "{")) {
      const entries: { key: string; value: ExprNode }[] = [];
      if (!this.match("punc", "}")) {
        while (true) {
          if (this.match("op", "...")) {
            this.parseArrowOrTernary();
          } else {
            const keyTok = this.next();
            let key: string;
            if (keyTok.kind === "ident" || keyTok.kind === "str" || keyTok.kind === "num") {
              key = keyTok.value;
            } else {
              throw new Error("Expected object key");
            }
            if (this.match("op", ":")) {
              entries.push({ key, value: this.parseArrowOrTernary() });
            } else {
              // Shorthand `{ x }`
              entries.push({ key, value: { type: "ident", name: key } });
            }
          }
          if (this.match("punc", ",")) {
            if (this.match("punc", "}")) break;
            continue;
          }
          if (!this.match("punc", "}")) throw new Error("Expected '}'");
          break;
        }
      }
      return { type: "object", entries };
    }
    throw new Error(`Unexpected token ${t.kind}:${t.value}`);
  }
}

export function parseExpression(src: string): ExprNode | null {
  try {
    const tokens = tokenize(src.trim());
    if (tokens.length <= 1) return null;
    const parser = new ExprParser(tokens);
    return parser.parse();
  } catch {
    return null;
  }
}

export type EvalEnv = Record<string, unknown>;

const SAFE_MATH: Record<string, (...args: number[]) => number> = {
  max: Math.max,
  min: Math.min,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  abs: Math.abs,
  pow: Math.pow,
  sqrt: Math.sqrt,
  trunc: Math.trunc,
};

export interface EvalBudget {
  steps: number;
  maxSteps: number;
  callDepth: number;
  maxCallDepth: number;
}

function createEvalBudget(): EvalBudget {
  return { steps: 0, maxSteps: 5000, callDepth: 0, maxCallDepth: 25 };
}

function safeToString(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function safeToNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" || typeof v === "boolean") return Number(v);
  return NaN;
}

function callSafeFn(fn: unknown, args: unknown[], receiver: unknown): unknown {
  if (typeof fn === "function") {
    try {
      return (fn as (...a: unknown[]) => unknown).apply(receiver, args);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function evalExpression(
  node: ExprNode,
  env: EvalEnv,
  depth = 0,
  budget: EvalBudget = createEvalBudget(),
): unknown {
  if (depth > 40 || budget.steps >= budget.maxSteps || budget.callDepth > budget.maxCallDepth) {
    return undefined;
  }
  budget.steps++;
  switch (node.type) {
    case "num":
      return node.value;
    case "str":
      return node.value;
    case "bool":
      return node.value;
    case "null":
      return null;
    case "ident": {
      if (Object.prototype.hasOwnProperty.call(env, node.name)) return env[node.name];
      if (node.name === "Math") return SAFE_MATH;
      if (node.name === "Number") return (v: unknown) => safeToNumber(v);
      if (node.name === "String") return (v: unknown) => safeToString(v);
      if (node.name === "Boolean") return (v: unknown) => Boolean(v);
      if (node.name === "parseInt") return (v: unknown, r?: number) => parseInt(safeToString(v), r ?? 10);
      if (node.name === "parseFloat") return (v: unknown) => parseFloat(safeToString(v));
      if (node.name === "Object") {
        return {
          keys: (o: unknown) => (o && typeof o === "object" ? Object.keys(o) : []),
          values: (o: unknown) => (o && typeof o === "object" ? Object.values(o) : []),
          entries: (o: unknown) => (o && typeof o === "object" ? Object.entries(o) : []),
        };
      }
      return undefined;
    }
    case "array":
      return node.elements.map((el) => evalExpression(el, env, depth + 1, budget));
    case "object": {
      const obj: Record<string, unknown> = {};
      for (const { key, value } of node.entries) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        obj[key] = evalExpression(value, env, depth + 1, budget);
      }
      return obj;
    }
    case "template": {
      let out = "";
      for (const p of node.parts) {
        if (typeof p === "string") out += p;
        else {
          const v = evalExpression(p, env, depth + 1, budget);
          out += safeToString(v);
        }
      }
      return out;
    }
    case "unary": {
      const v = evalExpression(node.arg, env, depth + 1, budget);
      if (node.op === "!") return !v;
      if (node.op === "-") return -safeToNumber(v);
      if (node.op === "+") return +safeToNumber(v);
      if (node.op === "typeof") return typeof v;
      return undefined;
    }
    case "binary": {
      if (node.op === "&&") {
        const l = evalExpression(node.left, env, depth + 1, budget);
        return l ? evalExpression(node.right, env, depth + 1, budget) : l;
      }
      if (node.op === "||") {
        const l = evalExpression(node.left, env, depth + 1, budget);
        return l ? l : evalExpression(node.right, env, depth + 1, budget);
      }
      if (node.op === "??") {
        const l = evalExpression(node.left, env, depth + 1, budget);
        return l !== null && l !== undefined ? l : evalExpression(node.right, env, depth + 1, budget);
      }
      const l = evalExpression(node.left, env, depth + 1, budget);
      const r = evalExpression(node.right, env, depth + 1, budget);
      switch (node.op) {
        case "+":
          return typeof l === "string" || typeof r === "string"
            ? `${safeToString(l)}${safeToString(r)}`
            : safeToNumber(l) + safeToNumber(r);
        case "-":
          return safeToNumber(l) - safeToNumber(r);
        case "*":
          return safeToNumber(l) * safeToNumber(r);
        case "/": {
          const rn = safeToNumber(r);
          return rn === 0 ? 0 : safeToNumber(l) / rn;
        }
        case "%": {
          const rn = safeToNumber(r);
          return rn === 0 ? 0 : safeToNumber(l) % rn;
        }
        case "===":
          return l === r;
        case "!==":
          return l !== r;
        case "==":
          try {
            return l == r;
          } catch {
            return false;
          }
        case "!=":
          try {
            return l != r;
          } catch {
            return true;
          }
        case "<":
          return safeToNumber(l) < safeToNumber(r);
        case ">":
          return safeToNumber(l) > safeToNumber(r);
        case "<=":
          return safeToNumber(l) <= safeToNumber(r);
        case ">=":
          return safeToNumber(l) >= safeToNumber(r);
        default:
          return undefined;
      }
    }
    case "ternary":
      return evalExpression(node.cond, env, depth + 1, budget)
        ? evalExpression(node.then, env, depth + 1, budget)
        : evalExpression(node.else, env, depth + 1, budget);
    case "member": {
      const obj = evalExpression(node.object, env, depth + 1, budget);
      if (obj === null || obj === undefined) return undefined;
      const key = node.computed
        ? evalExpression(node.property, env, depth + 1, budget)
        : node.property;
      const k = safeToString(key);
      if (k === "__proto__" || k === "constructor" || k === "prototype") return undefined;
      if (typeof obj === "number") {
        if (k === "toFixed") return (d?: number) => obj.toFixed(d);
        if (k === "toLocaleString") return (loc?: string, opts?: Intl.NumberFormatOptions) => obj.toLocaleString(loc, opts);
        return undefined;
      }
      if (typeof obj === "string") {
        if (k === "length") return obj.length;
        if (k === "trim") return () => obj.trim();
        if (k === "toLowerCase") return () => obj.toLowerCase();
        if (k === "toUpperCase") return () => obj.toUpperCase();
        if (k === "includes") return (s: string) => obj.includes(s);
        if (k === "slice") return (a?: number, b?: number) => obj.slice(a, b);
        return undefined;
      }
      if (Array.isArray(obj)) {
        if (k === "length") return obj.length;
        if (k === "includes") return (x: unknown) => obj.includes(x);
        if (k === "join") return (sep?: string) => obj.join(sep);
        if (k === "map") return (fn: unknown) => obj.map((v, idx) => callSafeFn(fn, [v, idx], undefined));
        if (k === "filter") return (fn: unknown) => obj.filter((v, idx) => Boolean(callSafeFn(fn, [v, idx], undefined)));
        if (k === "find") return (fn: unknown) => obj.find((v, idx) => Boolean(callSafeFn(fn, [v, idx], undefined)));
        if (k === "reduce") {
          return (fn: unknown, init?: unknown) =>
            init !== undefined
              ? obj.reduce((acc, v, idx) => callSafeFn(fn, [acc, v, idx], undefined), init)
              : obj.reduce((acc, v, idx) => callSafeFn(fn, [acc, v, idx], undefined));
        }
        if (k === "slice") return (a?: number, b?: number) => obj.slice(a, b);
        const numIdx = safeToNumber(key);
        if (Number.isInteger(numIdx)) return obj[numIdx];
        return undefined;
      }
      if (typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, k)) {
        return (obj as Record<string, unknown>)[k];
      }
      return undefined;
    }
    case "call": {
      if (node.callee.type === "member") {
        const recv = evalExpression(node.callee.object, env, depth + 1, budget);
        const fn = evalExpression(node.callee, env, depth + 1, budget);
        const args = node.args.map((a) => evalExpression(a, env, depth + 1, budget));
        return callSafeFn(fn, args, recv);
      }
      const fn = evalExpression(node.callee, env, depth + 1, budget);
      const args = node.args.map((a) => evalExpression(a, env, depth + 1, budget));
      return callSafeFn(fn, args, undefined);
    }
    case "arrow": {
      return (...args: unknown[]) => {
        if (budget.callDepth === 0) budget.steps = 0;
        if (budget.steps >= budget.maxSteps || budget.callDepth >= budget.maxCallDepth) {
          return undefined;
        }
        const nextEnv: EvalEnv = { ...env };
        node.params.forEach((p, idx) => {
          nextEnv[p] = args[idx];
        });
        budget.callDepth++;
        try {
          return evalExpression(node.body, nextEnv, 0, budget);
        } finally {
          budget.callDepth--;
        }
      };
    }
  }
}

export interface OpenUICompileContext {
  /** Map from DIL variable name -> OpenUI expression (e.g. `$monthly`, `$rate[0]`, or derived var name) */
  vars: Record<string, string>;
  /** Arrow function ASTs defined in `@body` (e.g. `fmt`, `qty`) that can be inlined or simplified */
  arrows: Record<string, ExprNode>;
  /** Static constants (arrays/objects/primitives) from `@body` for compile-time lookup */
  constants: EvalEnv;
  /** Number of decimal places to round formatted numbers to when encountering `.toLocaleString` / `.toFixed` */
  currencySymbol?: string;
}

export function quoteOpenUIStr(s: string): string {
  return JSON.stringify(s);
}

function openUIRoundExpr(expr: string, decimals: number): string {
  if (decimals <= 0) {
    return `((${expr}) >= 0 ? (((${expr}) + 0.5) - (((${expr}) + 0.5) % 1)) : (((${expr}) - 0.5) - (((${expr}) - 0.5) % 1)))`;
  }
  const factor = Math.pow(10, decimals);
  return `(((${expr}) >= 0 ? ((((${expr}) * ${factor}) + 0.5) - ((((${expr}) * ${factor}) + 0.5) % 1)) : ((((${expr}) * ${factor}) - 0.5) - ((((${expr}) * ${factor}) - 0.5) % 1))) / ${factor})`;
}

/**
 * Compile a DIL expression AST into an OpenUI Lang expression string.
 * Returns `null` if the expression uses features OpenUI Lang cannot express reactively.
 */
export function compileToOpenUIExpr(
  node: ExprNode,
  ctx: OpenUICompileContext,
  depth = 0,
): string | null {
  if (depth > 30) return null;
  switch (node.type) {
    case "num":
      return Number.isFinite(node.value) ? String(node.value) : null;
    case "str":
      return quoteOpenUIStr(node.value);
    case "bool":
      return node.value ? "true" : "false";
    case "null":
      return "null";
    case "ident": {
      if (Object.prototype.hasOwnProperty.call(ctx.vars, node.name)) {
        return ctx.vars[node.name];
      }
      if (Object.prototype.hasOwnProperty.call(ctx.constants, node.name)) {
        const v = ctx.constants[node.name];
        if (typeof v === "number" && Number.isFinite(v)) return String(v);
        if (typeof v === "string") return quoteOpenUIStr(v);
        if (typeof v === "boolean") return v ? "true" : "false";
      }
      return null;
    }
    case "template": {
      const compiled: string[] = [];
      for (const p of node.parts) {
        if (typeof p === "string") {
          if (p) compiled.push(quoteOpenUIStr(p));
        } else {
          const sub = compileToOpenUIExpr(p, ctx, depth + 1);
          if (!sub) return null;
          compiled.push(`(${sub})`);
        }
      }
      if (!compiled.length) return '""';
      // Ensure string concatenation by starting with "" if first isn't a string literal
      if (!compiled[0].startsWith('"')) compiled.unshift('""');
      return compiled.join(" + ");
    }
    case "unary": {
      const arg = compileToOpenUIExpr(node.arg, ctx, depth + 1);
      if (!arg) return null;
      if (node.op === "!") return `(!(${arg}))`;
      if (node.op === "-") return `(-(${arg}))`;
      if (node.op === "+") return `((${arg}) * 1)`;
      return null;
    }
    case "binary": {
      const l = compileToOpenUIExpr(node.left, ctx, depth + 1);
      if (!l) return null;
      const r = compileToOpenUIExpr(node.right, ctx, depth + 1);
      if (!r) return null;
      if (node.op === "===") return `((${l}) == (${r}))`;
      if (node.op === "!==") return `((${l}) != (${r}))`;
      if (node.op === "??") return `((${l}) != null ? (${l}) : (${r}))`;
      if (node.op === "||") {
        // Common numeric fallback: `Number(monthly) || 0`
        if (node.right.type === "num" && node.right.value === 0) return `((${l}) * 1)`;
        return `((${l}) || (${r}))`;
      }
      if (["+", "-", "*", "/", "%", "==", "!=", "<", ">", "<=", ">=", "&&"].includes(node.op)) {
        return `((${l}) ${node.op} (${r}))`;
      }
      return null;
    }
    case "ternary": {
      const c = compileToOpenUIExpr(node.cond, ctx, depth + 1);
      const t = compileToOpenUIExpr(node.then, ctx, depth + 1);
      const e = compileToOpenUIExpr(node.else, ctx, depth + 1);
      if (!c || !t || !e) return null;
      return `((${c}) ? (${t}) : (${e}))`;
    }
    case "call": {
      // Number(x), parseFloat(x), parseInt(x)
      if (
        node.callee.type === "ident" &&
        (node.callee.name === "Number" ||
          node.callee.name === "parseFloat" ||
          node.callee.name === "parseInt") &&
        node.args.length >= 1
      ) {
        const arg = compileToOpenUIExpr(node.args[0], ctx, depth + 1);
        return arg ? `((${arg}) * 1)` : null;
      }
      // Math.max / Math.min / Math.abs / Math.round / Math.floor / Math.ceil
      if (
        node.callee.type === "member" &&
        !node.callee.computed &&
        node.callee.object.type === "ident" &&
        node.callee.object.name === "Math"
      ) {
        const fn = node.callee.property;
        if (fn === "abs" && node.args.length === 1) {
          const a = compileToOpenUIExpr(node.args[0], ctx, depth + 1);
          return a ? `((${a}) < 0 ? -(${a}) : (${a}))` : null;
        }
        if (fn === "round" && node.args.length === 1) {
          const a = compileToOpenUIExpr(node.args[0], ctx, depth + 1);
          return a ? openUIRoundExpr(a, 0) : null;
        }
        if (fn === "floor" && node.args.length === 1) {
          const a = compileToOpenUIExpr(node.args[0], ctx, depth + 1);
          return a ? `((${a}) - ((${a}) % 1))` : null;
        }
        if (fn === "ceil" && node.args.length === 1) {
          const a = compileToOpenUIExpr(node.args[0], ctx, depth + 1);
          return a ? `(((${a}) % 1) == 0 ? (${a}) : (((${a}) - ((${a}) % 1)) + 1))` : null;
        }
        if ((fn === "max" || fn === "min") && node.args.length >= 2) {
          const compiledArgs = node.args.map((a) => compileToOpenUIExpr(a, ctx, depth + 1));
          if (compiledArgs.some((x) => !x)) return null;
          const op = fn === "max" ? ">" : "<";
          return compiledArgs.reduce((acc, cur) => `((${acc}) ${op} (${cur}) ? (${acc}) : (${cur}))`)!;
        }
        return null;
      }
      // Method calls: `.toFixed(n)` or `.toLocaleString(...)`
      if (node.callee.type === "member" && !node.callee.computed) {
        const method = node.callee.property;
        if (method === "toFixed") {
          const recv = compileToOpenUIExpr(node.callee.object, ctx, depth + 1);
          if (!recv) return null;
          const decimals =
            node.args[0]?.type === "num" ? node.args[0].value : 0;
          return openUIRoundExpr(recv, decimals);
        }
        if (method === "toLocaleString") {
          const recv = compileToOpenUIExpr(node.callee.object, ctx, depth + 1);
          if (!recv) return null;
          // Check currency option in 2nd arg
          let prefix = "";
          let decimals = 2;
          const opts = node.args[1];
          if (opts?.type === "object") {
            const style = opts.entries.find((e) => e.key === "style")?.value;
            const cur = opts.entries.find((e) => e.key === "currency")?.value;
            const maxF = opts.entries.find((e) => e.key === "maximumFractionDigits")?.value;
            if (style?.type === "str" && style.value === "currency") {
              if (cur?.type === "str" && cur.value === "GBP") prefix = "£";
              else if (cur?.type === "str" && cur.value === "USD") prefix = "$";
              else if (cur?.type === "str" && cur.value === "EUR") prefix = "€";
            }
            if (maxF?.type === "num") decimals = maxF.value;
          }
          const rounded = openUIRoundExpr(recv, decimals);
          return prefix ? `(${quoteOpenUIStr(prefix)} + (${rounded}))` : rounded;
        }
        return null;
      }
      // Inline arrow functions defined in `@body` (e.g. `fmt(annual)`, `qty(500)`)
      if (node.callee.type === "ident" && ctx.arrows[node.callee.name]) {
        const arrow = ctx.arrows[node.callee.name];
        if (arrow.type === "arrow" && arrow.params.length === node.args.length) {
          const subVars = { ...ctx.vars };
          for (let i = 0; i < arrow.params.length; i++) {
            const compiledArg = compileToOpenUIExpr(node.args[i], ctx, depth + 1);
            if (!compiledArg) return null;
            subVars[arrow.params[i]] = compiledArg;
          }
          return compileToOpenUIExpr(arrow.body, { ...ctx, vars: subVars }, depth + 1);
        }
      }
      return null;
    }
    case "member": {
      // Static object/array lookup when indexed by a reactive variable or constant
      if (node.object.type === "ident" && Object.prototype.hasOwnProperty.call(ctx.constants, node.object.name)) {
        const target = ctx.constants[node.object.name];
        if (!node.computed && target && typeof target === "object" && !Array.isArray(target)) {
          const v = (target as Record<string, unknown>)[node.property];
          if (typeof v === "string") return quoteOpenUIStr(v);
          if (typeof v === "number") return String(v);
          if (typeof v === "boolean") return v ? "true" : "false";
        }
        // Lookup object by reactive key: `map[selected]` → chained ternary!
        if (node.computed && target && typeof target === "object" && !Array.isArray(target)) {
          const keyExpr = compileToOpenUIExpr(node.property, ctx, depth + 1);
          if (!keyExpr) return null;
          const entries = Object.entries(target as Record<string, unknown>).filter(
            ([, v]) => typeof v === "string" || typeof v === "number",
          );
          if (entries.length > 0 && entries.length <= 12) {
            let chain = '""';
            for (let i = entries.length - 1; i >= 0; i--) {
              const [k, v] = entries[i];
              const lit = typeof v === "string" ? quoteOpenUIStr(v) : String(v);
              chain = `((${keyExpr}) == ${quoteOpenUIStr(k)} ? ${lit} : ${chain})`;
            }
            return chain;
          }
        }
      }
      return null;
    }
    default:
      return null;
  }
}
