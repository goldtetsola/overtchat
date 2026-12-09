import "server-only";
import { randomUUID } from "node:crypto";
import {
  OPENUI_TOOL_PART_TYPE,
  type OpenUIToolPart,
} from "@overtchat/shared";
import { validateOpenUIProgram } from "../openui/tools";
import type { ImportedPart } from "./types";
import {
  compileToOpenUIExpr,
  evalExpression,
  parseExpression,
  quoteOpenUIStr,
  type EvalEnv,
  type ExprNode,
  type OpenUICompileContext,
} from "./chatgpt-dil-expr";

// Only match ChatGPT's non-empty PUA kinds. OvertChat's native web-search
// citations use an empty kind (`\ue200\ue202turn0search0\ue201`) and must stay untouched.
const CHATGPT_PUA_KINDS = new Set([
  "cite",
  "filecite",
  "genui",
  "entity",
  "image_group",
  "product_entity",
  "products",
  "i",
  "url",
  "navlist",
  "video",
  "forecast",
  "product",
  "entity_metadata",
  "businesses_map",
  "link",
  "summary",
  "explore_more",
]);

const CHATGPT_PUA_RX = /\ue200([a-z_]+)\ue202([^\ue200\ue201]*)\ue201/g;

const DIL_BLOCK_TAGS = new Set([
  "Chart",
  "card",
  "box",
  "row",
  "col",
  "grid",
  "grid-item",
  "list",
  "Steps",
  "table",
  "form",
]);

const DIL_DROP_TAGS = new Set([
  "Cite",
  "FileCite",
  "MemoryCite",
  "AsyncImage",
  "AsyncImageGroup",
  "MapWidgetV2",
  "StockChart",
  "Rating",
  "ImagegenAskUserInput",
  "icon",
  "svg",
]);

const DIL_INLINE_DROP_RX =
  /<(?:Cite|FileCite|MemoryCite|AsyncImage|AsyncImageGroup|MapWidgetV2|StockChart|Rating|ImagegenAskUserInput|icon)\b(?:[^>"'`{}]|"[^"]*"|'[^']*'|`[^`]*`|\{[^}]*\})*\/>/g;

export interface ConvertOptions {
  validateOpenUI?: (ui: unknown) => string;
}

const BARE_CHATGPT_PUA_RX = /\ue200(?!\ue202)[^\ue200\ue201]*\ue201/g;
const NATIVE_OVERTCHAT_PUA_RX = /\ue200\ue202[^\ue200\ue201]*\ue201/g;

function isSafeLinkUrl(url: string): boolean {
  const trimmed = url.trim();
  if (/[\s)]/.test(trimmed)) return false;
  return (
    /^https?:\/\//i.test(trimmed) ||
    /^mailto:/i.test(trimmed) ||
    (trimmed.startsWith("/") && !trimmed.startsWith("//"))
  );
}

function safeStr(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function hasChatGPTPua(text: string): boolean {
  if (!text.includes("\ue200") && !text.includes("\ue201")) return false;
  if (/\ue200[a-z_]+\ue202[^\ue200\ue201]*\ue201/.test(text)) return true;
  if (/\ue200(?!\ue202)[^\ue200\ue201]*\ue201/.test(text)) return true;
  if (text.includes("\ue201")) {
    const withoutNative = text.replace(NATIVE_OVERTCHAT_PUA_RX, "");
    if (withoutNative.includes("\ue201")) return true;
  }
  return false;
}

function stripMdEmphasis(s: string): string {
  return s
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[\s(])\*([^*]+)\*(?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/\s*\n\s*/g, " — ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** Clean known ChatGPT PUA markers while leaving OvertChat's empty-kind markers untouched. */
export function cleanChatGPTPua(text: string): string {
  if (!hasChatGPTPua(text)) return text;
  let mutated = false;
  let cleaned = text.replace(CHATGPT_PUA_RX, (full, kind: string, payload: string) => {
    if (!CHATGPT_PUA_KINDS.has(kind)) return full;
    mutated = true;
    try {
      switch (kind) {
        case "entity": {
          const arr = JSON.parse(payload);
          if (Array.isArray(arr) && typeof arr[1] === "string") return arr[1];
          return "";
        }
        case "product_entity": {
          const arr = JSON.parse(payload);
          if (Array.isArray(arr) && typeof arr[1] === "string") return arr[1];
          return "";
        }
        case "entity_metadata": {
          const arr = JSON.parse(payload);
          if (Array.isArray(arr) && typeof arr[2] === "string") return arr[2];
          return "";
        }
        case "url": {
          const [label, href] = payload.split("\ue202");
          if (label && href && /^https?:\/\//i.test(href.trim())) {
            return `[${label.trim()}](${href.trim()})`;
          }
          return label?.trim() ?? "";
        }
        case "genui": {
          const obj = JSON.parse(payload);
          const mathContent = obj?.math_block_widget_always_prefetch_v2?.content;
          if (typeof mathContent === "string" && mathContent.trim()) {
            return `\n\n$$\n${mathContent.trim()}\n$$\n\n`;
          }
          return "";
        }
        case "product": {
          const obj = JSON.parse(payload);
          const name = typeof obj?.product_name === "string" ? obj.product_name.trim() : "";
          if (!name) return "";
          const merchant = typeof obj?.merchant_name === "string" ? obj.merchant_name.trim() : "";
          const price = typeof obj?.price === "string" ? obj.price.trim() : "";
          const meta = [merchant, price].filter(Boolean).join(", ");
          return meta ? `**${name}** (${meta})` : `**${name}**`;
        }
        case "businesses_map": {
          const entries = payload.split("\ue202");
          const lines: string[] = [];
          for (const raw of entries) {
            try {
              const b = JSON.parse(raw);
              if (b?.name) {
                const loc = b.location ? ` (${b.location})` : "";
                const desc = b.description ? ` — ${b.description}` : "";
                lines.push(`- **${b.name}**${loc}${desc}`);
              }
            } catch {
              // ignore malformed entry
            }
          }
          return lines.length ? `\n\n${lines.join("\n")}\n\n` : "";
        }
        case "products":
        case "explore_more": {
          const obj = JSON.parse(payload);
          if (Array.isArray(obj?.selections)) {
            const names = obj.selections
              .map((s: unknown) => (Array.isArray(s) && typeof s[1] === "string" ? s[1].trim() : ""))
              .filter(Boolean);
            if (names.length) return `\n\n${names.map((n: string) => `- ${n}`).join("\n")}\n\n`;
          }
          return "";
        }
        default:
          return "";
      }
    } catch {
      return "";
    }
  });
  // Drop bare ChatGPT PUA markers without `\ue202` (e.g. `\ue200memcite\ue201`, `\ue200map\ue201`, `\ue200cite: ...\ue201`)
  cleaned = cleaned.replace(BARE_CHATGPT_PUA_RX, () => {
    mutated = true;
    return "";
  });
  // Drop any stray unpaired `\ue201` not belonging to a valid native `\ue200\ue202...\ue201` marker
  if (cleaned.includes("\ue201")) {
    const next = cleaned.replace(/\ue200\ue202[^\ue200\ue201]*\ue201|\ue201/g, (m) => {
      if (m === "\ue201") {
        mutated = true;
        return "";
      }
      return m;
    });
    cleaned = next;
  }
  if (!mutated) return text;
  return cleaned
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/(?<=\S)[ \t]{2,}/g, " ");
}

function unescapeAttr(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function readAttr(attrs: string, name: string): string | null {
  const rx = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = rx.exec(attrs);
  if (!m) return null;
  return unescapeAttr(m[1] ?? m[2] ?? "");
}

/** Find matching closing brace `}` starting at `openPos` (where `src[openPos] === '{'`). */
function findMatchingBrace(src: string, openPos: number): number {
  let i = openPos;
  let depth = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === "\\") i++;
        else if (q === "`" && src[i] === "$" && src[i + 1] === "{") {
          const close = findMatchingBrace(src, i + 1);
          if (close === -1) return -1;
          i = close + 1;
          continue;
        }
        i++;
      }
      if (i < n) i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** Find end `>` of an opening tag starting at `<` (respecting quoted strings and `{...}`). */
function findTagEnd(src: string, start: number): { end: number; selfClosing: boolean } | null {
  let i = start + 1;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === "\\") i++;
        i++;
      }
      if (i < n) i++;
      continue;
    }
    if (ch === "{") {
      const close = findMatchingBrace(src, i);
      if (close === -1) return null;
      i = close + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === ">") {
      return { end: i + 1, selfClosing: true };
    }
    if (ch === ">") {
      return { end: i, selfClosing: false };
    }
    i++;
  }
  return null;
}

/** Find matching closing tag `</tagName>` starting after the opening tag's `>`. */
function findClosingTag(src: string, tagName: string, searchFrom: number): { closeStart: number; closeEnd: number } | null {
  let depth = 1;
  let i = searchFrom;
  const n = src.length;
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;

  while (i < n) {
    if (src.startsWith(closeTag, i)) {
      depth--;
      if (depth === 0) return { closeStart: i, closeEnd: i + closeTag.length };
      i += closeTag.length;
      continue;
    }
    if (src.startsWith(openPrefix, i)) {
      const nextCh = src[i + openPrefix.length];
      if (!nextCh || /[\s/>]/.test(nextCh)) {
        const tagEnd = findTagEnd(src, i);
        if (tagEnd) {
          if (!tagEnd.selfClosing) depth++;
          i = tagEnd.end + 1;
          continue;
        }
      }
    }
    if (src[i] === "{") {
      const close = findMatchingBrace(src, i);
      if (close !== -1) {
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  return null;
}

// ============================================================================
// DIL AST (tags, text, expressions, #each, #if, @body)
// ============================================================================

interface DilAttr {
  name: string;
  raw: string;
  isExpr: boolean;
}

type DilNode =
  | { type: "text"; value: string }
  | { type: "expr"; raw: string }
  | { type: "body"; code: string }
  | { type: "each"; listRaw: string; itemVar: string; indexVar?: string; children: DilNode[] }
  | { type: "if"; condRaw: string; thenChildren: DilNode[]; elseChildren: DilNode[] }
  | { type: "el"; tag: string; attrs: Record<string, DilAttr>; children: DilNode[] };

function parseAttributes(attrStr: string): Record<string, DilAttr> {
  const attrs: Record<string, DilAttr> = {};
  let i = 0;
  const n = attrStr.length;
  while (i < n) {
    while (i < n && /\s/.test(attrStr[i])) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && /[A-Za-z0-9_-]/.test(attrStr[i])) i++;
    if (i === nameStart) {
      i++;
      continue;
    }
    const name = attrStr.slice(nameStart, i);
    while (i < n && /\s/.test(attrStr[i])) i++;
    if (attrStr[i] !== "=") {
      attrs[name] = { name, raw: "true", isExpr: false };
      continue;
    }
    i++; // skip '='
    while (i < n && /\s/.test(attrStr[i])) i++;
    if (attrStr[i] === '"' || attrStr[i] === "'") {
      const q = attrStr[i++];
      const valStart = i;
      while (i < n && attrStr[i] !== q) {
        if (attrStr[i] === "\\") i++;
        i++;
      }
      attrs[name] = { name, raw: unescapeAttr(attrStr.slice(valStart, i)), isExpr: false };
      if (i < n) i++;
    } else if (attrStr[i] === "{") {
      const close = findMatchingBrace(attrStr, i);
      if (close === -1) break;
      attrs[name] = { name, raw: attrStr.slice(i + 1, close).trim(), isExpr: true };
      i = close + 1;
    } else {
      const valStart = i;
      while (i < n && !/[\s/>]/.test(attrStr[i])) i++;
      attrs[name] = { name, raw: attrStr.slice(valStart, i), isExpr: false };
    }
  }
  return attrs;
}

function parseDilNodes(src: string): DilNode[] {
  const nodes: DilNode[] = [];
  let i = 0;
  const n = src.length;
  let textStart = 0;

  const flushText = (end: number) => {
    if (end > textStart) {
      nodes.push({ type: "text", value: src.slice(textStart, end) });
    }
  };

  while (i < n) {
    if (src[i] === "{") {
      const close = findMatchingBrace(src, i);
      if (close !== -1) {
        const inner = src.slice(i + 1, close).trim();
        if (inner.startsWith("@body")) {
          flushText(i);
          nodes.push({ type: "body", code: inner.slice(5).trim() });
          i = close + 1;
          textStart = i;
          continue;
        }
        if (inner.startsWith("#each ")) {
          const match = /^#each\s+([\s\S]+?)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(inner);
          if (match) {
            const endEach = findBlockEnd(src, close + 1, "#each", "/each");
            if (endEach) {
              flushText(i);
              nodes.push({
                type: "each",
                listRaw: match[1].trim(),
                itemVar: match[2],
                indexVar: match[3],
                children: parseDilNodes(src.slice(close + 1, endEach.endStart)),
              });
              i = endEach.endAfter;
              textStart = i;
              continue;
            }
          }
        }
        if (inner.startsWith("#if ")) {
          const condRaw = inner.slice(4).trim();
          const endIf = findIfBlockEnd(src, close + 1);
          if (endIf) {
            flushText(i);
            const thenSlice = endIf.elseStart !== -1
              ? src.slice(close + 1, endIf.elseStart)
              : src.slice(close + 1, endIf.endStart);
            let elseChildren: DilNode[] = [];
            if (endIf.elseStart !== -1) {
              const rest = src.slice(endIf.elseAfter, endIf.endStart);
              elseChildren = endIf.elseIfCond
                ? parseDilNodes(`{#if ${endIf.elseIfCond}}${rest}{/if}`)
                : parseDilNodes(rest);
            }
            nodes.push({
              type: "if",
              condRaw,
              thenChildren: parseDilNodes(thenSlice),
              elseChildren,
            });
            i = endIf.endAfter;
            textStart = i;
            continue;
          }
        }
        // Expression interpolation `{expr}` (ignore empty or CSS-like `{ key: val }`)
        if (inner && !inner.startsWith("/") && !inner.startsWith(":")) {
          flushText(i);
          nodes.push({ type: "expr", raw: inner });
          i = close + 1;
          textStart = i;
          continue;
        }
      }
    }

    if (src[i] === "<" && i + 1 < n && /[A-Za-z]/.test(src[i + 1])) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9-]/.test(src[j])) j++;
      const tagName = src.slice(i + 1, j);
      const tagEnd = findTagEnd(src, i);
      if (tagEnd) {
        const attrSlice = src.slice(j, tagEnd.selfClosing ? tagEnd.end - 1 : tagEnd.end);
        const attrs = parseAttributes(attrSlice);
        if (tagEnd.selfClosing) {
          flushText(i);
          nodes.push({ type: "el", tag: tagName, attrs, children: [] });
          i = tagEnd.end + 1;
          textStart = i;
          continue;
        }
        const closeInfo = findClosingTag(src, tagName, tagEnd.end + 1);
        if (closeInfo) {
          flushText(i);
          const innerSlice = src.slice(tagEnd.end + 1, closeInfo.closeStart);
          nodes.push({
            type: "el",
            tag: tagName,
            attrs,
            children: tagName === "CodeBlock" || tagName === "WritingBlock"
              ? [{ type: "text", value: innerSlice }]
              : parseDilNodes(innerSlice),
          });
          i = closeInfo.closeEnd;
          textStart = i;
          continue;
        }
      }
    }
    i++;
  }
  flushText(n);
  return nodes;
}

function findBlockEnd(
  src: string,
  from: number,
  openToken: string,
  closeToken: string,
): { endStart: number; endAfter: number } | null {
  let depth = 1;
  let i = from;
  const n = src.length;
  while (i < n) {
    if (src[i] === "{") {
      const close = findMatchingBrace(src, i);
      if (close !== -1) {
        const inner = src.slice(i + 1, close).trim();
        if (inner.startsWith(openToken + " ")) depth++;
        else if (inner === closeToken) {
          depth--;
          if (depth === 0) return { endStart: i, endAfter: close + 1 };
        }
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  return null;
}

function findIfBlockEnd(
  src: string,
  from: number,
): { elseStart: number; elseAfter: number; elseIfCond?: string; endStart: number; endAfter: number } | null {
  let depth = 1;
  let elseStart = -1;
  let elseAfter = -1;
  let elseIfCond: string | undefined;
  let i = from;
  const n = src.length;
  while (i < n) {
    if (src[i] === "{") {
      const close = findMatchingBrace(src, i);
      if (close !== -1) {
        const inner = src.slice(i + 1, close).trim();
        if (inner.startsWith("#if ")) depth++;
        else if (depth === 1 && elseStart === -1 && (inner === ":else" || inner.startsWith(":else if "))) {
          elseStart = i;
          elseAfter = close + 1;
          if (inner.startsWith(":else if ")) {
            elseIfCond = inner.slice(9).trim();
          }
        } else if (inner === "/if") {
          depth--;
          if (depth === 0) return { elseStart, elseAfter, elseIfCond, endStart: i, endAfter: close + 1 };
        }
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  return null;
}

// ============================================================================
// @body Environment Builder
// ============================================================================

interface StateDecl {
  name: string;
  setter: string;
  initExpr: ExprNode | null;
  initVal: unknown;
}

interface DerivedDecl {
  name: string;
  expr: ExprNode;
}

interface DilScope {
  env: EvalEnv;
  states: StateDecl[];
  derived: DerivedDecl[];
  arrows: Record<string, ExprNode>;
}

function collectBodyNodes(nodes: DilNode[], out: string[]): void {
  for (const node of nodes) {
    if (node.type === "body") out.push(node.code);
    else if (node.type === "el") collectBodyNodes(node.children, out);
    else if (node.type === "each") collectBodyNodes(node.children, out);
    else if (node.type === "if") {
      collectBodyNodes(node.thenChildren, out);
      collectBodyNodes(node.elseChildren, out);
    }
  }
}

function buildScope(bodyCodes: string[]): DilScope {
  const env: EvalEnv = {};
  const states: StateDecl[] = [];
  const derived: DerivedDecl[] = [];
  const arrows: Record<string, ExprNode> = {};

  for (const rawCode of bodyCodes) {
    // Handle `const [x, setX] = DIL.useState(init)`
    const stateMatch = /^(?:const|let|var)\s+\[\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\]\s*=\s*DIL\.useState\(([\s\S]+)\)\s*;?$/.exec(
      rawCode.trim(),
    );
    if (stateMatch) {
      const [, name, setter, initRaw] = stateMatch;
      const initExpr = parseExpression(initRaw);
      const initVal = initExpr ? evalExpression(initExpr, env) : undefined;
      env[name] = initVal;
      states.push({ name, setter, initExpr, initVal });
      continue;
    }
    // Handle `const foo = expr`
    const declMatch = /^(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([\s\S]+?)\s*;?$/.exec(
      rawCode.trim(),
    );
    if (declMatch) {
      const [, name, exprRaw] = declMatch;
      const expr = parseExpression(exprRaw);
      if (expr) {
        if (expr.type === "arrow") {
          arrows[name] = expr;
          env[name] = evalExpression(expr, env);
        } else {
          env[name] = evalExpression(expr, env);
          derived.push({ name, expr });
        }
      }
    }
  }

  return { env, states, derived, arrows };
}

function evalAttr(attr: DilAttr | undefined, env: EvalEnv): unknown {
  if (!attr) return undefined;
  if (!attr.isExpr) return attr.raw;
  const ast = parseExpression(attr.raw);
  return ast ? evalExpression(ast, env) : attr.raw;
}

// ============================================================================
// Chart -> OpenUI Converter
// ============================================================================

interface ChatGPTChartContent {
  chartType?: string;
  meta?: { title?: string; description?: string; footer?: string };
  xKey?: string;
  series?: { dataKey: string; label?: string; valuePrefix?: string; valueSuffix?: string }[];
  layout?: string;
  data?: Record<string, unknown>[];
}

function buildChartOpenUI(
  content: ChatGPTChartContent,
  validate: (ui: unknown) => string,
  toolCallId: string,
): ImportedPart {
  const data = Array.isArray(content.data) ? content.data : [];
  const xKey = content.xKey ?? (data[0] ? Object.keys(data[0])[0] : "label");
  const series = Array.isArray(content.series) ? content.series : [];
  const title = content.meta?.title?.trim() ?? "";
  const description = content.meta?.description?.trim() ?? "";
  const footer = content.meta?.footer?.trim() ?? "";

  // Build readable markdown fallback table
  const mdLines: string[] = [];
  if (title) mdLines.push(`**${title}**`);
  if (description) mdLines.push(`*${description}*`);
  if (data.length && series.length) {
    const headers = [xKey, ...series.map((s) => s.label || s.dataKey)];
    mdLines.push(`| ${headers.join(" | ")} |`);
    mdLines.push(`| ${headers.map(() => "---").join(" | ")} |`);
    for (const row of data) {
      const cells = [
        String(row[xKey] ?? ""),
        ...series.map((s) => {
          const v = row[s.dataKey];
          return `${s.valuePrefix ?? ""}${v ?? ""}${s.valueSuffix ?? ""}`;
        }),
      ];
      mdLines.push(`| ${cells.join(" | ")} |`);
    }
  }
  if (footer) mdLines.push(`*${footer}*`);
  const fallbackText = mdLines.join("\n\n").trim() || "Chart data unavailable.";

  if (!data.length || !series.length) {
    return { type: "text", text: fallbackText };
  }

  const labels = data.map((row) => String(row[xKey] ?? ""));
  const lines: string[] = [];
  const rootChildren: string[] = [];

  if (title || description) {
    rootChildren.push("hdr");
    lines.push(
      description
        ? `hdr = CardHeader(${quoteOpenUIStr(title || "Chart")}, ${quoteOpenUIStr(description)})`
        : `hdr = CardHeader(${quoteOpenUIStr(title)})`,
    );
  }

  const seriesNames: string[] = [];
  series.forEach((s, idx) => {
    const sName = `s${idx}`;
    seriesNames.push(sName);
    const labelSuffix =
      s.valuePrefix || s.valueSuffix
        ? ` (${[s.valuePrefix, s.valueSuffix].filter(Boolean).join("")})`
        : "";
    const cat = `${s.label || s.dataKey}${labelSuffix}`;
    const vals = data.map((row) => {
      const n = Number(row[s.dataKey]);
      return Number.isFinite(n) ? n : 0;
    });
    lines.push(`${sName} = Series(${quoteOpenUIStr(cat)}, [${vals.join(", ")}])`);
  });

  const isHorizontal = content.layout === "vertical";
  const chartComp =
    content.chartType === "line"
      ? "LineChart"
      : isHorizontal
        ? "HorizontalBarChart"
        : "BarChart";
  rootChildren.push("chart");
  lines.push(
    `chart = ${chartComp}([${labels.map(quoteOpenUIStr).join(", ")}], [${seriesNames.join(", ")}])`,
  );

  if (footer) {
    rootChildren.push("ftr");
    lines.push(`ftr = TextContent(${quoteOpenUIStr(footer)}, "small")`);
  }

  const program = [`root = Card([${rootChildren.join(", ")}])`, ...lines].join("\n");
  try {
    const valid = validate(program);
    return makeOpenUIPart(toolCallId, valid, fallbackText);
  } catch {
    return { type: "text", text: fallbackText };
  }
}

// ============================================================================
// Checklist -> OpenUI Converter
// ============================================================================

interface ChecklistGroup {
  title: string;
  items: { label: string; description: string }[];
}

function collectChecklistGroups(nodes: DilNode[], env: EvalEnv): ChecklistGroup[] {
  const groups: ChecklistGroup[] = [];
  let currentGroup: ChecklistGroup = { title: "", items: [] };

  const pushCurrentIfAny = () => {
    if (currentGroup.items.length) {
      groups.push(currentGroup);
      currentGroup = { title: "", items: [] };
    }
  };

  const walk = (list: DilNode[], localEnv: EvalEnv) => {
    for (const node of list) {
      if (node.type === "each") {
        const ast = parseExpression(node.listRaw);
        const arr = ast ? evalExpression(ast, localEnv) : null;
        if (Array.isArray(arr)) {
          arr.forEach((item, idx) => {
            const nextEnv: EvalEnv = { ...localEnv, [node.itemVar]: item };
            if (node.indexVar) nextEnv[node.indexVar] = idx;
            walk(node.children, nextEnv);
          });
        }
        continue;
      }
      if (node.type === "if") {
        const ast = parseExpression(node.condRaw);
        const ok = ast ? Boolean(evalExpression(ast, localEnv)) : false;
        walk(ok ? node.thenChildren : node.elseChildren, localEnv);
        continue;
      }
      if (node.type === "el") {
        if (node.tag === "checkbox") {
          const text = renderInlineText(node.children, localEnv).trim();
          const labelAttr = evalAttr(node.attrs.label, localEnv);
          const label = text || (typeof labelAttr === "string" ? labelAttr.trim() : "");
          if (label) {
            currentGroup.items.push({ label, description: "" });
          }
          continue;
        }
        // Section heading right before checkboxes
        if (
          (node.tag === "text" || node.tag === "title" || node.tag === "label" || node.tag === "caption") &&
          !containsTag(node.children, "checkbox")
        ) {
          const heading = renderInlineText(node.children, localEnv).replace(/^\*\*|\*\*$/g, "").trim();
          if (heading && heading.length <= 120) {
            if (currentGroup.items.length) pushCurrentIfAny();
            currentGroup.title = heading;
          }
          continue;
        }
        walk(node.children, localEnv);
      }
    }
  };

  walk(nodes, env);
  pushCurrentIfAny();
  return groups;
}

function buildChecklistOpenUI(
  rawTitle: string,
  groups: ChecklistGroup[],
  validate: (ui: unknown) => string,
  toolCallId: string,
): ImportedPart | null {
  const totalItems = groups.reduce((acc, g) => acc + g.items.length, 0);
  if (totalItems === 0) return null;

  const title = stripMdEmphasis(rawTitle);
  const cleanGroups = groups.map((g) => ({
    title: stripMdEmphasis(g.title),
    items: g.items.map((item) => ({
      label: stripMdEmphasis(item.label),
      description: stripMdEmphasis(item.description),
    })),
  }));

  const mdLines: string[] = [];
  if (title) mdLines.push(`**${title}**`);
  for (const g of cleanGroups) {
    if (g.title && g.title !== title) mdLines.push(`### ${g.title}`);
    for (const item of g.items) {
      mdLines.push(`- [ ] ${item.label}${item.description ? ` — ${item.description}` : ""}`);
    }
  }
  const fallbackText = mdLines.join("\n").trim();

  const lines: string[] = [];
  const rootChildren: string[] = [];
  const headerTitle = title || (cleanGroups.length === 1 ? cleanGroups[0].title : "");
  if (headerTitle) {
    rootChildren.push("hdr");
    lines.push(`hdr = CardHeader(${quoteOpenUIStr(headerTitle)})`);
  }

  const fieldNames: string[] = [];
  const stateVars: string[] = [];

  cleanGroups.forEach((g, gi) => {
    const stateVar = `$grp${gi}`;
    stateVars.push(stateVar);
    const defaults: Record<string, boolean> = {};
    const itemRefs: string[] = [];
    g.items.forEach((item, ii) => {
      const key = `i${gi}_${ii}`;
      defaults[key] = false;
      const itemRef = `cb_${gi}_${ii}`;
      itemRefs.push(itemRef);
      lines.push(
        `${itemRef} = CheckBoxItem(${quoteOpenUIStr(item.label)}, ${quoteOpenUIStr(item.description)}, ${quoteOpenUIStr(key)}, false)`,
      );
    });
    lines.unshift(`${stateVar} = ${JSON.stringify(defaults)}`);
    const grpRef = `cbg_${gi}`;
    lines.push(`${grpRef} = CheckBoxGroup(${quoteOpenUIStr(`group_${gi}`)}, [${itemRefs.join(", ")}], null, ${stateVar})`);
    const fcRef = `fc_${gi}`;
    fieldNames.push(fcRef);
    const label =
      g.title && g.title !== headerTitle ? g.title : cleanGroups.length === 1 ? "Checklist" : `Section ${gi + 1}`;
    lines.push(`${fcRef} = FormControl(${quoteOpenUIStr(label)}, ${grpRef})`);
  });

  rootChildren.push("frm");
  lines.push(`btns = Buttons([Button("Reset", @Reset(${stateVars.join(", ")}), "secondary")])`);
  lines.push(`frm = Form("checklist", btns, [${fieldNames.join(", ")}])`);

  const program = [`root = Card([${rootChildren.join(", ")}])`, ...lines].join("\n");
  try {
    const valid = validate(program);
    return makeOpenUIPart(toolCallId, valid, fallbackText);
  } catch {
    return null;
  }
}

// ============================================================================
// Interactive Calculator / Selector -> OpenUI Compiler
// ============================================================================

interface CompiledControl {
  stateName: string;
  openUIVar: string;
  kind: "input" | "select" | "slider" | "radio";
  label: string;
  initVal: unknown;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  step?: number;
  inputType?: "text" | "number";
}

function buildInteractiveOpenUI(
  nodes: DilNode[],
  scope: DilScope,
  fallbackMarkdown: string,
  validate: (ui: unknown) => string,
  toolCallId: string,
): ImportedPart | null {
  if (!scope.states.length) return null;

  const stateByName = new Map(scope.states.map((s) => [s.name, s]));
  const controls: CompiledControl[] = [];
  const usedStateNames = new Set<string>();
  let cardTitle = "";

  // Extract controls + labels from the DIL tree
  const scanControls = (list: DilNode[], inheritedLabel = "") => {
    let lastLabel = inheritedLabel;
    for (const node of list) {
      if (node.type !== "el") continue;
      if (node.tag === "title" && !cardTitle && !containsExpr(node.children)) {
        cardTitle = renderInlineText(node.children, scope.env).trim();
        continue;
      }
      if (node.tag === "label" || node.tag === "caption" || node.tag === "text") {
        const t = renderInlineText(node.children, scope.env).replace(/^\*\*|\*\*$/g, "").trim();
        if (t && t.length <= 120) lastLabel = t;
      }
      if (node.tag === "row" && !containsAnyControl(node.children)) {
        const lblNode = node.children.find((c) => c.type === "el" && c.tag === "label") as
          | Extract<DilNode, { type: "el" }>
          | undefined;
        if (lblNode) {
          const t = renderInlineText(lblNode.children, scope.env).replace(/^\*\*|\*\*$/g, "").trim();
          if (t && t.length <= 120) lastLabel = t;
        }
      }
      if (node.tag === "input" && node.attrs.value?.isExpr) {
        const stateName = node.attrs.value.raw.trim();
        const decl = stateByName.get(stateName);
        if (decl && !usedStateNames.has(stateName)) {
          usedStateNames.add(stateName);
          const inputTypeAttr = String(evalAttr(node.attrs.inputType ?? node.attrs.type, scope.env) ?? "");
          controls.push({
            stateName,
            openUIVar: `$${stateName}`,
            kind: "input",
            label: lastLabel || stateName,
            initVal: String(decl.initVal ?? ""),
            inputType: inputTypeAttr === "number" ? "number" : "text",
          });
          lastLabel = "";
          continue;
        }
      }
      if (node.tag === "select" && node.attrs.value?.isExpr) {
        const stateName = node.attrs.value.raw.trim();
        const decl = stateByName.get(stateName);
        const rawOpts = evalAttr(node.attrs.options, scope.env);
        if (decl && !usedStateNames.has(stateName) && Array.isArray(rawOpts) && rawOpts.length) {
          const options = rawOpts
            .map((o: unknown) => {
              if (typeof o === "string") return { value: o, label: o };
              if (o && typeof o === "object") {
                const r = o as Record<string, unknown>;
                return { value: String(r.value ?? r.label ?? ""), label: String(r.label ?? r.value ?? "") };
              }
              return null;
            })
            .filter((o): o is { value: string; label: string } => Boolean(o && o.value));
          if (options.length) {
            usedStateNames.add(stateName);
            controls.push({
              stateName,
              openUIVar: `$${stateName}`,
              kind: "select",
              label: lastLabel || stateName,
              initVal: String(decl.initVal ?? options[0].value),
              options,
            });
            lastLabel = "";
            continue;
          }
        }
      }
      if (node.tag === "slider" && node.attrs.value?.isExpr) {
        const stateName = node.attrs.value.raw.trim();
        const decl = stateByName.get(stateName);
        if (decl && !usedStateNames.has(stateName)) {
          const min = Number(evalAttr(node.attrs.min, scope.env) ?? 0);
          const max = Number(evalAttr(node.attrs.max, scope.env) ?? 100);
          const step = Number(evalAttr(node.attrs.step, scope.env) ?? 1);
          const initNum = Number(decl.initVal ?? min);
          if (Number.isFinite(min) && Number.isFinite(max) && Number.isFinite(initNum)) {
            usedStateNames.add(stateName);
            const labelAttr = evalAttr(node.attrs.label, scope.env);
            controls.push({
              stateName,
              openUIVar: `$${stateName}`,
              kind: "slider",
              label: (typeof labelAttr === "string" && labelAttr.trim()) || lastLabel || stateName,
              initVal: [initNum],
              min,
              max,
              step: Number.isFinite(step) && step > 0 ? step : 1,
            });
            lastLabel = "";
            continue;
          }
        }
      }
      if ((node.tag === "radio-group" || node.tag === "segmented-control") && node.attrs.value?.isExpr) {
        const stateName = node.attrs.value.raw.trim();
        const decl = stateByName.get(stateName);
        if (decl && !usedStateNames.has(stateName)) {
          let options: { value: string; label: string }[] = [];
          if (node.tag === "segmented-control") {
            const rawOpts = evalAttr(node.attrs.options, scope.env);
            if (Array.isArray(rawOpts)) {
              options = rawOpts
                .map((o: unknown) => {
                  if (typeof o === "string") return { value: o, label: o };
                  if (o && typeof o === "object") {
                    const r = o as Record<string, unknown>;
                    return { value: String(r.value ?? r.label ?? ""), label: String(r.label ?? r.value ?? "") };
                  }
                  return null;
                })
                .filter((o): o is { value: string; label: string } => Boolean(o && o.value));
            }
          } else {
            for (const ch of node.children) {
              if (ch.type === "el" && ch.tag === "radio") {
                const v = String(evalAttr(ch.attrs.value, scope.env) ?? "");
                const lbl = renderInlineText(ch.children, scope.env).trim();
                if (v && lbl) options.push({ value: v, label: lbl });
              }
            }
          }
          if (options.length) {
            usedStateNames.add(stateName);
            controls.push({
              stateName,
              openUIVar: `$${stateName}`,
              kind: "radio",
              label: lastLabel || stateName,
              initVal: String(decl.initVal ?? options[0].value),
              options,
            });
            lastLabel = "";
            continue;
          }
        }
      }
      if (node.children.length) {
        scanControls(node.children, node.tag === "grid-item" || node.tag === "box" ? "" : lastLabel);
      }
    }
  };

  scanControls(nodes);
  if (!controls.length) return null;

  // Build OpenUI expression compilation context
  const vars: Record<string, string> = {};
  for (const c of controls) {
    vars[c.stateName] = c.kind === "slider" ? `${c.openUIVar}[0]` : c.openUIVar;
  }

  const derivedLines: string[] = [];
  const ctx: OpenUICompileContext = {
    vars,
    arrows: scope.arrows,
    constants: scope.env,
  };

  for (const d of scope.derived) {
    const compiled = compileToOpenUIExpr(d.expr, ctx);
    if (compiled) {
      const safeName = `v_${d.name}`;
      derivedLines.push(`${safeName} = ${compiled}`);
      ctx.vars[d.name] = safeName;
    }
  }

  // Extract reactive output rows and headlines from the tree
  const entityRows: { left: string; rightExpr: string }[] = [];
  const reactiveTexts: { expr: string; size?: "small" | "default" | "large-heavy" }[] = [];

  const extractOutputs = (
    list: DilNode[],
    localEnv: EvalEnv,
    localVars: Record<string, string>,
    groupPrefix = "",
  ) => {
    const localCtx: OpenUICompileContext = { ...ctx, vars: localVars, constants: localEnv };
    let pendingStaticLabel = "";
    for (let idx = 0; idx < list.length; idx++) {
      const node = list[idx];
      if (node.type === "each") {
        const ast = parseExpression(node.listRaw);
        // Case A: inline array literal with reactive expressions (e.g. `[{name:"Pay personally",val:annual}, ...]`)
        if (ast?.type === "array" && ast.elements.length <= 12) {
          let emittedInline = false;
          for (const elAst of ast.elements) {
            if (elAst.type === "object") {
              const nameEntry = elAst.entries.find((e) => e.key === "name" || e.key === "label");
              const valEntry = elAst.entries.find((e) => e.key === "val" || e.key === "value");
              if (nameEntry && valEntry) {
                const nExpr = compileToOpenUIExpr(nameEntry.value, localCtx);
                const vExpr = compileToOpenUIExpr(valEntry.value, localCtx);
                if (nExpr && vExpr) {
                  const labelVal = stripMdEmphasis(String(evalExpression(nameEntry.value, localEnv) ?? ""));
                  const fmtCall = findFirstExprMatching(node.children, `${node.itemVar}.${valEntry.key}`);
                  let formattedExpr = `("" + (${vExpr}))`;
                  if (fmtCall) {
                    const callAst = parseExpression(fmtCall);
                    if (callAst) {
                      const mapped = compileMemberReplaced(callAst, node.itemVar, valEntry.key, vExpr, localCtx);
                      if (mapped) formattedExpr = mapped;
                    }
                  }
                  if (labelVal) {
                    entityRows.push({
                      left: groupPrefix ? `${groupPrefix} — ${labelVal}` : labelVal,
                      rightExpr: formattedExpr,
                    });
                    emittedInline = true;
                  }
                }
              }
            }
          }
          if (emittedInline) {
            pendingStaticLabel = "";
            continue;
          }
        }
        // Case B: static array from `@body` (e.g. `{#each offers as o, i}`) — unroll with compile-time constants
        const staticArr = ast ? evalExpression(ast, localEnv) : null;
        if (Array.isArray(staticArr) && staticArr.length <= 12) {
          staticArr.forEach((item, itemIdx) => {
            const nextEnv: EvalEnv = { ...localEnv, [node.itemVar]: item };
            if (node.indexVar) nextEnv[node.indexVar] = itemIdx;
            const itemPrefix =
              item && typeof item === "object" && typeof (item as Record<string, unknown>).name === "string"
                ? stripMdEmphasis(String((item as Record<string, unknown>).name))
                : groupPrefix;
            extractOutputs(node.children, nextEnv, localVars, itemPrefix);
          });
        }
        pendingStaticLabel = "";
        continue;
      }
      if (node.type === "if") {
        // Static `#if` condition (e.g. `{#if i>0}`)
        const ast = parseExpression(node.condRaw);
        const compiledCond = ast ? compileToOpenUIExpr(ast, localCtx) : null;
        if (!compiledCond && ast) {
          const ok = Boolean(evalExpression(ast, localEnv));
          extractOutputs(ok ? node.thenChildren : node.elseChildren, localEnv, localVars, groupPrefix);
        }
        continue;
      }
      if (node.type !== "el") continue;
      if (["input", "select", "slider", "radio-group", "segmented-control", "button", "checkbox"].includes(node.tag)) {
        pendingStaticLabel = "";
        continue;
      }
      // Skip rows that are just labels above a slider (e.g. `<row><label>Fee</label>**{fmt(fee)}**</row>` right before `<slider>`)
      if (
        node.tag === "row" &&
        node.children.some((c) => c.type === "el" && c.tag === "label") &&
        list.slice(idx + 1).some((sib) => sib.type === "el" && ["slider", "input", "select", "radio-group", "segmented-control"].includes(sib.tag))
      ) {
        pendingStaticLabel = "";
        continue;
      }
      // Key-value row: `<row><text>Label</text><spacer/><text>{expr}</text></row>` or `<row><text>Label</text>**{expr}**</row>`
      if (node.tag === "row" && containsExpr(node.children) && !containsAnyControl(node.children)) {
        const meaningful = node.children.filter(
          (c) =>
            !(c.type === "text" && !c.value.trim()) &&
            !(c.type === "el" && (DIL_DROP_TAGS.has(c.tag) || c.tag === "spacer" || c.tag === "button")),
        );
        if (meaningful.length >= 2 && meaningful[0].type === "el" && !containsExpr(meaningful[0].children)) {
          const leftLabel = stripMdEmphasis(renderInlineText(meaningful[0].children, localEnv));
          const rightNodes = meaningful.slice(1);
          const rightCompiled = compileChildrenToOpenUIString(rightNodes, localCtx);
          if (leftLabel && rightCompiled) {
            entityRows.push({
              left: groupPrefix ? `${groupPrefix} — ${leftLabel}` : leftLabel,
              rightExpr: rightCompiled,
            });
            pendingStaticLabel = "";
            continue;
          }
        }
      }
      // Static label/caption/text inside a KPI box/card — remember for next reactive title/text sibling!
      if (
        (node.tag === "caption" || node.tag === "text" || node.tag === "label") &&
        !containsExpr(node.children) &&
        !containsAnyControl(node.children)
      ) {
        const lbl = stripMdEmphasis(renderInlineText(node.children, localEnv));
        if (lbl && lbl.length <= 90 && lbl !== groupPrefix) {
          pendingStaticLabel = lbl;
        }
        continue;
      }
      // Reactive headline / caption / text
      if (
        (node.tag === "title" || node.tag === "caption" || node.tag === "text") &&
        containsExpr(node.children)
      ) {
        if (groupPrefix) {
          const rendered = stripMdEmphasis(renderInlineText(node.children, localEnv));
          if (rendered === groupPrefix) continue;
        }
        const compiled = compileChildrenToOpenUIString(node.children, localCtx);
        if (compiled) {
          if (pendingStaticLabel && node.tag !== "caption") {
            entityRows.push({
              left: groupPrefix ? `${groupPrefix} — ${pendingStaticLabel}` : pendingStaticLabel,
              rightExpr: compiled,
            });
            pendingStaticLabel = "";
          } else {
            pendingStaticLabel = "";
            reactiveTexts.push({
              expr: compiled,
              size: node.tag === "title" ? "large-heavy" : node.tag === "caption" ? "small" : "default",
            });
          }
          continue;
        }
      }
      if (node.children.length) {
        extractOutputs(node.children, localEnv, localVars, groupPrefix);
        pendingStaticLabel = "";
      }
    }
  };

  extractOutputs(nodes, scope.env, vars);

  // Must have at least one reactive output to warrant a live OpenUI calculator;
  // otherwise static markdown is cleaner (e.g. pure prompt-submission radio buttons).
  if (!entityRows.length && !reactiveTexts.length) return null;

  const lines: string[] = [];
  const rootChildren: string[] = [];

  const cleanCardTitle = stripMdEmphasis(cardTitle);
  if (cleanCardTitle) {
    rootChildren.push("hdr");
    lines.push(`hdr = CardHeader(${quoteOpenUIStr(cleanCardTitle)})`);
  }

  // State declarations
  const resetVars: string[] = [];
  for (const c of controls) {
    resetVars.push(c.openUIVar);
    lines.push(`${c.openUIVar} = ${JSON.stringify(c.initVal)}`);
  }

  // Derived expressions
  lines.push(...derivedLines);

  // Form controls
  const fcRefs: string[] = [];
  controls.forEach((c, idx) => {
    const ctrlRef = `ctrl_${idx}`;
    const fcRef = `fc_${idx}`;
    fcRefs.push(fcRef);
    const cleanLabel = stripMdEmphasis(c.label) || c.stateName;
    if (c.kind === "input") {
      lines.push(
        `${ctrlRef} = Input(${quoteOpenUIStr(c.stateName)}, null, ${quoteOpenUIStr(c.inputType ?? "text")}, null, ${c.openUIVar})`,
      );
    } else if (c.kind === "select" && c.options) {
      const optRefs: string[] = [];
      c.options.forEach((o, oi) => {
        const oRef = `opt_${idx}_${oi}`;
        optRefs.push(oRef);
        lines.push(`${oRef} = SelectItem(${quoteOpenUIStr(o.value)}, ${quoteOpenUIStr(stripMdEmphasis(o.label))})`);
      });
      lines.push(
        `${ctrlRef} = Select(${quoteOpenUIStr(c.stateName)}, [${optRefs.join(", ")}], null, null, ${c.openUIVar})`,
      );
    } else if (c.kind === "slider") {
      const min = c.min ?? 0;
      const max = c.max ?? 100;
      const step = c.step ?? 1;
      const variant = step >= 1 ? "continuous" : "discrete";
      lines.push(
        `${ctrlRef} = Slider(${quoteOpenUIStr(c.stateName)}, "${variant}", ${min}, ${max}, ${step}, ${JSON.stringify(c.initVal)}, ${quoteOpenUIStr(cleanLabel)}, null, ${c.openUIVar})`,
      );
    } else if (c.kind === "radio" && c.options) {
      const optRefs: string[] = [];
      c.options.forEach((o, oi) => {
        const oRef = `rad_${idx}_${oi}`;
        optRefs.push(oRef);
        lines.push(`${oRef} = RadioItem(${quoteOpenUIStr(stripMdEmphasis(o.label))}, "", ${quoteOpenUIStr(o.value)})`);
      });
      lines.push(
        `${ctrlRef} = RadioGroup(${quoteOpenUIStr(c.stateName)}, [${optRefs.join(", ")}], ${quoteOpenUIStr(String(c.initVal))}, null, ${c.openUIVar})`,
      );
    }
    const fcLabel = c.kind === "slider" ? "" : cleanLabel;
    lines.push(`${fcRef} = FormControl(${quoteOpenUIStr(fcLabel)}, ${ctrlRef})`);
  });

  rootChildren.push("frm");
  lines.push(`btns = Buttons([Button("Reset", @Reset(${resetVars.join(", ")}), "secondary")])`);
  lines.push(`frm = Form("calc", btns, [${fcRefs.join(", ")}])`);

  if (entityRows.length) {
    rootChildren.push("sep1", "results");
    lines.push(`sep1 = Separator()`);
    const rowExprs = entityRows.map(
      (r) => `{left: ${quoteOpenUIStr(r.left)}, right: ("" + (${r.rightExpr})), rightVariant: "number"}`,
    );
    lines.push(`results = EntityList([${rowExprs.join(", ")}])`);
  }

  reactiveTexts.forEach((rt, idx) => {
    const tRef = `out_${idx}`;
    rootChildren.push(tRef);
    const sizeArg = rt.size ? `, ${quoteOpenUIStr(rt.size)}` : "";
    lines.push(`${tRef} = TextContent("" + (${rt.expr})${sizeArg})`);
  });

  const program = [`root = Card([${rootChildren.join(", ")}])`, ...lines].join("\n");
  try {
    const valid = validate(program);
    return makeOpenUIPart(toolCallId, valid, fallbackMarkdown);
  } catch {
    return null;
  }
}

function findFirstExprMatching(nodes: DilNode[], needle: string): string | null {
  for (const n of nodes) {
    if (n.type === "expr" && n.raw.includes(needle)) return n.raw;
    if (n.type === "el") {
      const found = findFirstExprMatching(n.children, needle);
      if (found) return found;
    }
  }
  return null;
}

function compileMemberReplaced(
  ast: ExprNode,
  objName: string,
  propName: string,
  replacementExpr: string,
  ctx: OpenUICompileContext,
): string | null {
  const placeholder = "__itemVal__";
  const rewrite = (node: ExprNode): ExprNode => {
    if (
      node.type === "member" &&
      !node.computed &&
      node.object.type === "ident" &&
      node.object.name === objName &&
      node.property === propName
    ) {
      return { type: "ident", name: placeholder };
    }
    if (node.type === "call") {
      return { type: "call", callee: rewrite(node.callee), args: node.args.map(rewrite) };
    }
    if (node.type === "binary") {
      return { type: "binary", op: node.op, left: rewrite(node.left), right: rewrite(node.right) };
    }
    if (node.type === "unary") {
      return { type: "unary", op: node.op, arg: rewrite(node.arg) };
    }
    if (node.type === "ternary") {
      return { type: "ternary", cond: rewrite(node.cond), then: rewrite(node.then), else: rewrite(node.else) };
    }
    return node;
  };
  return compileToOpenUIExpr(rewrite(ast), {
    ...ctx,
    vars: { ...ctx.vars, [placeholder]: replacementExpr },
  });
}

function compileChildrenToOpenUIString(nodes: DilNode[], ctx: OpenUICompileContext): string | null {
  const parts: string[] = [];
  let hasReactive = false;
  for (const node of nodes) {
    if (node.type === "text") {
      const t = node.value.replace(/\s+/g, " ");
      const stripped = t.replace(/^\s*\*+\s*|\s*\*+\s*$/g, "");
      if (stripped.trim()) parts.push(quoteOpenUIStr(stripped));
    } else if (node.type === "expr") {
      const ast = parseExpression(node.raw);
      if (!ast) return null;
      const compiled = compileToOpenUIExpr(ast, ctx);
      if (!compiled) return null;
      parts.push(`(${compiled})`);
      hasReactive = true;
    } else if (node.type === "el") {
      if (DIL_DROP_TAGS.has(node.tag)) continue;
      if (containsExpr(node.children)) {
        const sub = compileChildrenToOpenUIString(node.children, ctx);
        if (!sub) return null;
        parts.push(sub);
        hasReactive = true;
      } else {
        const staticTxt = renderInlineText(node.children, ctx.constants).replace(/\s+/g, " ");
        if (staticTxt.trim()) parts.push(quoteOpenUIStr(staticTxt));
      }
    }
  }
  if (!hasReactive || !parts.length) return null;
  if (!parts[0].startsWith('"')) parts.unshift('""');
  return parts.join(" + ");
}

// ============================================================================
// Static Markdown Renderer for DIL AST
// ============================================================================

function renderInlineText(nodes: DilNode[], env: EvalEnv): string {
  const out: string[] = [];
  const appendPart = (piece: string, isElementBoundary: boolean) => {
    if (!piece) return;
    if (isElementBoundary && out.length > 0) {
      const prev = out[out.length - 1];
      const isBareEmphasis = (s: string) => /^[*_]+$/.test(s.trim());
      if (
        prev &&
        !isBareEmphasis(prev) &&
        !isBareEmphasis(piece) &&
        !/[\s(—–\-\/]$/.test(prev) &&
        !/^[\s),.;:!?—–\-\/]/.test(piece)
      ) {
        out.push(" — ");
      }
    }
    out.push(piece);
  };
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        appendPart(node.value, false);
        break;
      case "body":
        break;
      case "expr": {
        const ast = parseExpression(node.raw);
        const val = ast ? evalExpression(ast, env) : undefined;
        if (val !== undefined && val !== null) appendPart(safeStr(val), false);
        break;
      }
      case "each": {
        const ast = parseExpression(node.listRaw);
        const arr = ast ? evalExpression(ast, env) : null;
        if (Array.isArray(arr)) {
          arr.forEach((item, idx) => {
            const nextEnv: EvalEnv = { ...env, [node.itemVar]: item };
            if (node.indexVar) nextEnv[node.indexVar] = idx;
            appendPart(renderInlineText(node.children, nextEnv), idx > 0);
          });
        }
        break;
      }
      case "if": {
        const ast = parseExpression(node.condRaw);
        const ok = ast ? Boolean(evalExpression(ast, env)) : false;
        appendPart(renderInlineText(ok ? node.thenChildren : node.elseChildren, env), false);
        break;
      }
      case "el": {
        if (DIL_DROP_TAGS.has(node.tag)) break;
        if (node.tag === "Entity") {
          const v = evalAttr(node.attrs.value, env);
          if (typeof v === "string" && v) appendPart(v, false);
          break;
        }
        if (node.tag === "Link") {
          const url = safeStr(evalAttr(node.attrs.url ?? node.attrs.href, env)).trim();
          const title = safeStr(evalAttr(node.attrs.title, env)).trim() || renderInlineText(node.children, env).trim();
          if (url && isSafeLinkUrl(url) && title) appendPart(`[${title}](${url})`, false);
          else if (title) appendPart(title, false);
          break;
        }
        if (node.tag === "badge") {
          const t = renderInlineText(node.children, env).trim();
          if (t) appendPart(`\`${t}\``, true);
          break;
        }
        if (node.tag === "spacer") {
          out.push(" — ");
          break;
        }
        const isInline = Boolean(node.attrs.inline);
        appendPart(renderInlineText(node.children, env), !isInline);
        break;
      }
    }
  }
  return out.join("").replace(/[ \t]+/g, " ");
}

function renderDilToMarkdown(nodes: DilNode[], env: EvalEnv): string {
  const blocks: string[] = [];

  for (const node of nodes) {
    switch (node.type) {
      case "body":
        break;
      case "text": {
        const t = node.value.trim();
        if (t) blocks.push(dedentLines(t));
        break;
      }
      case "expr": {
        const ast = parseExpression(node.raw);
        const val = ast ? evalExpression(ast, env) : undefined;
        const rendered = safeStr(val).trim();
        if (rendered) {
          blocks.push(rendered);
        }
        break;
      }
      case "each": {
        const ast = parseExpression(node.listRaw);
        const arr = ast ? evalExpression(ast, env) : null;
        if (Array.isArray(arr)) {
          const items: string[] = [];
          arr.forEach((item, idx) => {
            const nextEnv: EvalEnv = { ...env, [node.itemVar]: item };
            if (node.indexVar) nextEnv[node.indexVar] = idx;
            const rendered = renderDilToMarkdown(node.children, nextEnv).trim();
            if (rendered) items.push(rendered);
          });
          if (items.length) blocks.push(items.join("\n"));
        }
        break;
      }
      case "if": {
        const ast = parseExpression(node.condRaw);
        const ok = ast ? Boolean(evalExpression(ast, env)) : false;
        const rendered = renderDilToMarkdown(ok ? node.thenChildren : node.elseChildren, env).trim();
        if (rendered) blocks.push(rendered);
        break;
      }
      case "el": {
        if (DIL_DROP_TAGS.has(node.tag) || node.tag === "button") break;
        if (node.tag === "divider") {
          blocks.push("---");
          break;
        }
        if (node.tag === "spacer") break;
        if (node.tag === "WritingBlock") {
          const body = renderInlineText(node.children, env).trim();
          if (body) {
            blocks.push(
              body
                .split("\n")
                .map((l) => (l.trim() ? `> ${l}` : ">"))
                .join("\n"),
            );
          }
          break;
        }
        if (node.tag === "CodeBlock") {
          const lang = String(evalAttr(node.attrs.language, env) ?? "").trim();
          const code = node.children.map((c) => (c.type === "text" ? c.value : "")).join("").trim();
          if (code) blocks.push(`\`\`\`${lang}\n${code}\n\`\`\``);
          break;
        }
        if (node.tag === "table") {
          const tableMd = renderTableMarkdown(node.children, env);
          if (tableMd) blocks.push(tableMd);
          break;
        }
        if (node.tag === "list") {
          const listMd = renderListMarkdown(node.children, env, false);
          if (listMd) blocks.push(listMd);
          break;
        }
        if (node.tag === "Steps") {
          const stepsMd = renderListMarkdown(node.children, env, true);
          if (stepsMd) blocks.push(stepsMd);
          break;
        }
        if (node.tag === "checkbox") {
          const t = renderInlineText(node.children, env).trim();
          if (t) blocks.push(`- [ ] ${t}`);
          break;
        }
        if (node.tag === "radio-group") {
          const opts: string[] = [];
          for (const ch of node.children) {
            if (ch.type === "el" && ch.tag === "radio") {
              const t = renderInlineText(ch.children, env).trim();
              if (t) opts.push(`- ${t}`);
            }
          }
          if (opts.length) blocks.push(opts.join("\n"));
          break;
        }
        if (node.tag === "segmented-control" || node.tag === "select") {
          const rawOpts = evalAttr(node.attrs.options, env);
          const cur = evalAttr(node.attrs.value, env);
          if (Array.isArray(rawOpts) && rawOpts.length) {
            const labels = rawOpts.map((o: unknown) => {
              if (typeof o === "string") return o === cur ? `**${o}**` : o;
              if (o && typeof o === "object") {
                const r = o as Record<string, unknown>;
                const lbl = String(r.label ?? r.value ?? "");
                return String(r.value) === String(cur) ? `**${lbl}**` : lbl;
              }
              return "";
            }).filter(Boolean);
            if (labels.length) blocks.push(labels.join(" · "));
          }
          break;
        }
        if (node.tag === "input" || node.tag === "slider") {
          const v = evalAttr(node.attrs.value, env);
          if (v !== undefined && v !== null && String(v).trim()) {
            blocks.push(`**${String(v).trim()}**`);
          }
          break;
        }
        if (node.tag === "title") {
          const t = renderInlineText(node.children, env).trim();
          if (t) blocks.push(`**${t}**`);
          break;
        }
        if (node.tag === "caption") {
          const t = renderInlineText(node.children, env).trim();
          if (t) blocks.push(`*${t}*`);
          break;
        }
        if (node.tag === "label" || node.tag === "text") {
          const t = renderInlineText(node.children, env).trim();
          if (t) blocks.push(t);
          break;
        }
        if (node.tag === "Entity") {
          const v = evalAttr(node.attrs.value, env);
          const rendered = typeof v === "string" && v.trim() ? v.trim() : renderInlineText(node.children, env).trim();
          if (rendered) blocks.push(rendered);
          break;
        }
        if (node.tag === "Link") {
          const url = safeStr(evalAttr(node.attrs.url ?? node.attrs.href, env)).trim();
          const title = safeStr(evalAttr(node.attrs.title, env)).trim() || renderInlineText(node.children, env).trim();
          if (url && isSafeLinkUrl(url) && title) blocks.push(`[${title}](${url})`);
          else if (title) blocks.push(title);
          break;
        }
        if (node.tag === "badge") {
          const t = renderInlineText(node.children, env).trim();
          if (t) blocks.push(`\`${t}\``);
          break;
        }
        if (node.tag === "row") {
          const rowMd = renderRowMarkdown(node.children, env);
          if (rowMd) blocks.push(rowMd);
          break;
        }
        // Container elements (`box`, `card`, `col`, `grid`, `grid-item`, `form`, etc.)
        const inner = renderDilToMarkdown(node.children, env).trim();
        if (inner) blocks.push(inner);
        break;
      }
    }
  }

  return blocks
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/(?:^|\n)---(?:\n+---)+/g, "\n---")
    .trim();
}

function renderRowMarkdown(children: DilNode[], env: EvalEnv): string {
  const meaningful = children.filter(
    (c) =>
      !(c.type === "text" && !c.value.trim()) &&
      !(c.type === "el" && (DIL_DROP_TAGS.has(c.tag) || c.tag === "spacer" || c.tag === "button")),
  );
  if (!meaningful.length) return "";
  // Simple 2-cell label + value row -> "**Label:** Value"
  if (
    meaningful.length === 2 &&
    meaningful.every((c) => c.type === "el" && ["text", "title", "label", "caption", "badge"].includes(c.tag))
  ) {
    const left = renderInlineText((meaningful[0] as Extract<DilNode, { type: "el" }>).children, env).trim();
    const right = renderInlineText((meaningful[1] as Extract<DilNode, { type: "el" }>).children, env).trim();
    if (left && right) {
      const rightTag = (meaningful[1] as Extract<DilNode, { type: "el" }>).tag;
      return rightTag === "badge" ? `**${left}** \`${right}\`` : `- **${left}:** ${right}`;
    }
  }
  // If children are simple inline pieces, join on one line
  const parts = meaningful.map((c) => renderDilToMarkdown([c], env).trim()).filter(Boolean);
  if (parts.length && parts.every((p) => !p.includes("\n") && p.length < 120)) {
    return parts.join(" — ");
  }
  return parts.join("\n\n");
}

function renderTableMarkdown(children: DilNode[], env: EvalEnv): string {
  const rows: string[][] = [];
  const collectRows = (list: DilNode[], localEnv: EvalEnv) => {
    for (const n of list) {
      if (n.type === "each") {
        const ast = parseExpression(n.listRaw);
        const arr = ast ? evalExpression(ast, localEnv) : null;
        if (Array.isArray(arr)) {
          arr.forEach((item, idx) => {
            const nextEnv: EvalEnv = { ...localEnv, [n.itemVar]: item };
            if (n.indexVar) nextEnv[n.indexVar] = idx;
            collectRows(n.children, nextEnv);
          });
        }
      } else if (n.type === "el" && n.tag === "table-row") {
        const cells: string[] = [];
        for (const c of n.children) {
          if (c.type === "el" && c.tag === "table-cell") {
            cells.push(renderInlineText(c.children, localEnv).trim().replace(/\|/g, "\\|"));
          }
        }
        if (cells.length) rows.push(cells);
      } else if (n.type === "el") {
        collectRows(n.children, localEnv);
      }
    }
  };
  collectRows(children, env);
  if (!rows.length) return "";
  const colCount = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => r[i] ?? "");
  const header = pad(rows[0]);
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.slice(1).map((r) => `| ${pad(r).join(" | ")} |`),
  ];
  return lines.join("\n");
}

function renderListMarkdown(children: DilNode[], env: EvalEnv, ordered: boolean): string {
  const items: string[] = [];
  const collect = (list: DilNode[], localEnv: EvalEnv) => {
    for (const n of list) {
      if (n.type === "each") {
        const ast = parseExpression(n.listRaw);
        const arr = ast ? evalExpression(ast, localEnv) : null;
        if (Array.isArray(arr)) {
          arr.forEach((item, idx) => {
            const nextEnv: EvalEnv = { ...localEnv, [n.itemVar]: item };
            if (n.indexVar) nextEnv[n.indexVar] = idx;
            collect(n.children, nextEnv);
          });
        }
      } else if (n.type === "el" && (n.tag === "list-item" || n.tag === "Step")) {
        const titleAttr = evalAttr(n.attrs.title, localEnv);
        const body = renderDilToMarkdown(n.children, localEnv).trim().replace(/\n+/g, " ");
        const text = typeof titleAttr === "string" && titleAttr.trim()
          ? `**${titleAttr.trim()}**${body ? ` — ${body}` : ""}`
          : body;
        if (text) items.push(text);
      } else if (n.type === "el") {
        collect(n.children, localEnv);
      }
    }
  };
  collect(children, env);
  return items.map((item, idx) => (ordered ? `${idx + 1}. ${item}` : `- ${item}`)).join("\n");
}

function dedentLines(s: string): string {
  return s
    .split("\n")
    .map((l) => l.replace(/^[ \t]+/, ""))
    .join("\n");
}

function containsTag(nodes: DilNode[], tag: string): boolean {
  for (const n of nodes) {
    if (n.type === "el") {
      if (n.tag === tag || containsTag(n.children, tag)) return true;
    } else if (n.type === "each" && containsTag(n.children, tag)) {
      return true;
    } else if (n.type === "if" && (containsTag(n.thenChildren, tag) || containsTag(n.elseChildren, tag))) {
      return true;
    }
  }
  return false;
}

function containsAnyControl(nodes: DilNode[]): boolean {
  for (const tag of ["input", "select", "slider", "radio-group", "segmented-control", "checkbox", "textarea"]) {
    if (containsTag(nodes, tag)) return true;
  }
  return false;
}

function containsExpr(nodes: DilNode[]): boolean {
  for (const n of nodes) {
    if (n.type === "expr") return true;
    if (n.type === "el" && containsExpr(n.children)) return true;
    if (n.type === "each" && containsExpr(n.children)) return true;
    if (n.type === "if" && (containsExpr(n.thenChildren) || containsExpr(n.elseChildren))) return true;
  }
  return false;
}

function makeOpenUIPart(toolCallId: string, ui: string, text: string): ImportedPart {
  const part = {
    type: OPENUI_TOOL_PART_TYPE,
    toolCallId,
    state: "output-available" as const,
    input: { ui, text },
    output: { displayed: true, text },
  } satisfies OpenUIToolPart;
  return part;
}

// ============================================================================
// Top-level Unified Scanner & Part Assembler
// ============================================================================

function cleanInlineChatGPTTags(text: string): string {
  let out = text;

  // <Entity ... value="Name" .../> -> Name
  out = out.replace(/<Entity\b([^>]*)\/>/g, (_m, attrs: string) => readAttr(attrs, "value") ?? "");
  out = out.replace(/<Entity\b([^>]*)>([\s\S]*?)<\/Entity>/g, (_m, attrs: string, inner: string) =>
    inner.trim() || readAttr(attrs, "value") || "",
  );

  // <Link url="..." title="..."/> -> [title](url) (only ChatGPT `url=` attribute, never React `href=`)
  out = out.replace(/<Link\b([^>]*)\/>/g, (full, attrs: string) => {
    const url = readAttr(attrs, "url")?.trim();
    if (!url) return full;
    const title = readAttr(attrs, "title")?.trim() || url;
    return isSafeLinkUrl(url) ? `[${title}](${url})` : title;
  });
  out = out.replace(/<Link\b([^>]*)>([\s\S]*?)<\/Link>/g, (full, attrs: string, inner: string) => {
    const url = readAttr(attrs, "url")?.trim();
    if (!url) return full;
    const title = inner.trim() || readAttr(attrs, "title")?.trim() || url;
    return isSafeLinkUrl(url) ? `[${title}](${url})` : title;
  });

  // Drop unresolvable self-closing ChatGPT tags
  out = out.replace(DIL_INLINE_DROP_RX, "");

  return out;
}

function isLikelyDilBlock(src: string, start: number, tag: string): boolean {
  if (!DIL_BLOCK_TAGS.has(tag)) return false;
  if (tag === "table") {
    const close = findClosingTag(src, "table", start + 6);
    if (!close) return false;
    const body = src.slice(start, close.closeEnd);
    return body.includes("<table-row") || body.includes("<table-cell");
  }
  if (tag === "list") {
    const close = findClosingTag(src, "list", start + 5);
    if (!close) return false;
    return src.slice(start, close.closeEnd).includes("<list-item");
  }
  if (tag === "form") {
    const close = findClosingTag(src, "form", start + 5);
    if (!close) return false;
    const body = src.slice(start, close.closeEnd);
    return /<(?:box|row|grid|radio-group|segmented-control|slider|checkbox|text|title|caption)\b/.test(body);
  }
  return true;
}

function findMatchingDirectiveClose(src: string, openPos: number, kind: "if" | "each"): number {
  const openToken = `{#${kind}`;
  const closeToken = `{/${kind}}`;
  let depth = 0;
  let i = openPos;
  const n = src.length;
  while (i < n) {
    if (src.startsWith(openToken, i) && /[\s(\[]/.test(src[i + openToken.length] ?? "")) {
      const braceEnd = findMatchingBrace(src, i);
      if (braceEnd === -1) return -1;
      depth++;
      i = braceEnd + 1;
      continue;
    }
    if (src.startsWith(closeToken, i)) {
      depth--;
      if (depth === 0) return i + closeToken.length;
      i += closeToken.length;
      continue;
    }
    if (src[i] === "{") {
      const braceEnd = findMatchingBrace(src, i);
      if (braceEnd !== -1) {
        i = braceEnd + 1;
        continue;
      }
    }
    i++;
  }
  return -1;
}

function extractChartContent(node: Extract<DilNode, { type: "el" }>, env: EvalEnv): ChatGPTChartContent | null {
  const attr = node.attrs.content;
  if (!attr) return null;
  if (attr.isExpr) {
    try {
      return JSON.parse(attr.raw) as ChatGPTChartContent;
    } catch {
      const ast = parseExpression(attr.raw);
      const val = ast ? evalExpression(ast, env) : null;
      return val && typeof val === "object" ? (val as ChatGPTChartContent) : null;
    }
  }
  try {
    return JSON.parse(attr.raw) as ChatGPTChartContent;
  } catch {
    return null;
  }
}

function convertDilBlock(
  blockText: string,
  inheritedBodyCodes: string[],
  validate: (ui: unknown) => string,
  nextId: () => string,
): ImportedPart[] {
  const cleanedBlock = cleanChatGPTPua(blockText);
  const nodes = parseDilNodes(cleanedBlock);
  const bodyCodes: string[] = [...inheritedBodyCodes];
  collectBodyNodes(nodes, bodyCodes);
  const scope = buildScope(bodyCodes);

  const out: ImportedPart[] = [];

  // Extract any embedded `<Chart .../>` nodes first while keeping surrounding content in order
  if (containsTag(nodes, "Chart")) {
    const emitWithCharts = (list: DilNode[]) => {
      let buffer: DilNode[] = [];
      const flushBuffer = () => {
        if (!buffer.length) return;
        out.push(...convertSingleDilGroup(buffer, scope, validate, nextId));
        buffer = [];
      };
      for (const node of list) {
        if (node.type === "el" && node.tag === "Chart") {
          flushBuffer();
          const content = extractChartContent(node, scope.env);
          if (content) out.push(buildChartOpenUI(content, validate, nextId()));
        } else if (node.type === "el" && containsTag(node.children, "Chart")) {
          flushBuffer();
          emitWithCharts(node.children);
        } else {
          buffer.push(node);
        }
      }
      flushBuffer();
    };
    emitWithCharts(nodes);
    return out;
  }

  return convertSingleDilGroup(nodes, scope, validate, nextId);
}

function convertSingleDilGroup(
  nodes: DilNode[],
  scope: DilScope,
  validate: (ui: unknown) => string,
  nextId: () => string,
): ImportedPart[] {
  const fallbackMd = renderDilToMarkdown(nodes, scope.env);

  // 1. Checklist -> OpenUI CheckBoxGroup
  if (
    containsTag(nodes, "checkbox") &&
    !containsTag(nodes, "slider") &&
    !containsTag(nodes, "input") &&
    !containsTag(nodes, "segmented-control")
  ) {
    const groups = collectChecklistGroups(nodes, scope.env);
    if (groups.length) {
      const titleNode = findFirstHeading(nodes, scope.env);
      const card = buildChecklistOpenUI(titleNode, groups, validate, nextId());
      if (card) return [card];
    }
  }

  // 2. Interactive calculator / selector -> live OpenUI Card with reactive expressions
  if (
    scope.states.length > 0 &&
    (containsTag(nodes, "input") ||
      containsTag(nodes, "select") ||
      containsTag(nodes, "slider") ||
      containsTag(nodes, "radio-group") ||
      containsTag(nodes, "segmented-control"))
  ) {
    const card = buildInteractiveOpenUI(nodes, scope, fallbackMd, validate, nextId());
    if (card) return [card];
  }

  // 3. Static DIL layout -> clean Markdown
  return fallbackMd ? [{ type: "text", text: fallbackMd }] : [];
}

function findFirstHeading(nodes: DilNode[], env: EvalEnv): string {
  for (const n of nodes) {
    if (n.type === "el" && (n.tag === "title" || n.tag === "caption")) {
      const t = renderInlineText(n.children, env).trim();
      if (t) return t;
    }
    if (n.type === "el" && n.tag === "row") {
      const t = renderInlineText(n.children, env).replace(/\bReset\b/g, "").replace(/^\*\*|\*\*$/g, "").trim();
      if (t && t.length <= 100) return t;
    }
    if (n.type === "el" && (n.tag === "box" || n.tag === "card")) {
      const sub = findFirstHeading(n.children, env);
      if (sub) return sub;
    }
  }
  return "";
}

function toBlockquote(md: string): string {
  const trimmed = md.trim();
  if (!trimmed) return "";
  return trimmed
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");
}

type ScannedPart =
  | { type: "text"; text: string; verbatim?: boolean }
  | Exclude<ImportedPart, { type: "text" }>;

function scanTopLevel(
  input: string,
  validate: (ui: unknown) => string,
  nextId: () => string,
  inheritedBodyCodes: string[] = [],
): { parts: ScannedPart[]; changed: boolean } {
  const src = input.replace(/\r\n/g, "\n");
  const parts: ScannedPart[] = [];
  const sharedBodyCodes = [...inheritedBodyCodes];
  let changed = false;
  let i = 0;
  const n = src.length;
  let plainStart = 0;
  let plainBuf = "";

  const appendPlain = (end: number) => {
    if (end > plainStart) {
      plainBuf += src.slice(plainStart, end);
    }
  };

  const flushPlain = (end: number) => {
    appendPlain(end);
    if (plainBuf) {
      const cleaned = cleanStrayLeafTags(cleanInlineChatGPTTags(cleanChatGPTPua(plainBuf)));
      if (cleaned !== plainBuf) changed = true;
      if (cleaned) parts.push({ type: "text", text: cleaned });
      plainBuf = "";
    }
  };

  while (i < n) {
    // 1. Fenced code block (``` or ~~~, including indented/blockquoted fences) — preserve verbatim
    if (i === 0 || src[i - 1] === "\n") {
      let lead = i;
      while (lead < n && (src[lead] === " " || src[lead] === "\t" || src[lead] === ">")) lead++;
      if (lead < n && (src[lead] === "`" || src[lead] === "~")) {
        const fenceChar = src[lead];
        let j = lead;
        while (j < n && src[j] === fenceChar) j++;
        const fenceLen = j - lead;
        const lineEnd = src.indexOf("\n", j);
        const infoStr = lineEnd === -1 ? src.slice(j) : src.slice(j, lineEnd);
        const validInfo = fenceChar !== "`" || !infoStr.includes("`");
        if (fenceLen >= 3 && validInfo) {
          flushPlain(i);
          if (lineEnd === -1) {
            parts.push({ type: "text", text: src.slice(i), verbatim: true });
            return { parts, changed };
          }
          const afterOpen = lineEnd + 1;
          const closeRx = new RegExp(`^([ \\t>]*${fenceChar}{${fenceLen},})[ \\t]*(?=$|\\ue200)`, "m");
          const closeMatch = closeRx.exec(src.slice(afterOpen));
          if (closeMatch) {
            const endIdx = afterOpen + closeMatch.index + closeMatch[1].length;
            parts.push({ type: "text", text: src.slice(i, endIdx), verbatim: true });
            i = endIdx;
            plainStart = i;
            continue;
          } else {
            parts.push({ type: "text", text: src.slice(i), verbatim: true });
            return { parts, changed };
          }
        }
      }
    }

    // 2. <WritingBlock ...>body</WritingBlock> — may contain nested fenced code blocks (or be truncated at EOF)
    if (src.startsWith("<WritingBlock", i) && /[\s>]/.test(src[i + 13] ?? "")) {
      const tagEnd = findTagEnd(src, i);
      if (tagEnd && !tagEnd.selfClosing) {
        const close = findClosingTag(src, "WritingBlock", tagEnd.end + 1);
        flushPlain(i);
        changed = true;
        const inner = close
          ? src.slice(tagEnd.end + 1, close.closeStart)
          : src.slice(tagEnd.end + 1);
        const innerParts = mergeAdjacentTextParts(
          scanTopLevel(inner, validate, nextId, sharedBodyCodes).parts,
        );
        for (const p of innerParts) {
          if (p.type === "text") {
            const quoted = toBlockquote(p.text);
            if (quoted) parts.push({ type: "text", text: `\n\n${quoted}\n\n` });
          } else {
            parts.push(p);
          }
        }
        i = close ? close.closeEnd : n;
        plainStart = i;
        continue;
      }
    }

    // 3. <CodeBlock language="...">code</CodeBlock> — preserve code verbatim as fenced block
    if (src.startsWith("<CodeBlock", i) && /[\s>]/.test(src[i + 10] ?? "")) {
      const tagEnd = findTagEnd(src, i);
      if (tagEnd && !tagEnd.selfClosing) {
        const close = findClosingTag(src, "CodeBlock", tagEnd.end + 1);
        if (close) {
          flushPlain(i);
          changed = true;
          const attrs = src.slice(i + 10, tagEnd.end);
          const lang = (readAttr(attrs, "language") ?? "").trim();
          const code = src.slice(tagEnd.end + 1, close.closeStart).trim();
          if (code) {
            parts.push({ type: "text", text: "\n\n" });
            parts.push({ type: "text", text: `\`\`\`${lang}\n${code}\n\`\`\``, verbatim: true });
            parts.push({ type: "text", text: "\n\n" });
          }
          i = close.closeEnd;
          plainStart = i;
          continue;
        }
      }
    }

    // 4. `{@body ...}` sequence (optionally followed immediately by a DIL block or directive)
    if (src.startsWith("{@body", i) && /[\s\r\n]/.test(src[i + 6] ?? "")) {
      let j = i;
      let lastEnd = i;
      const localCodes: string[] = [];
      while (j < n) {
        while (j < n && /[ \t\r\n]/.test(src[j])) j++;
        if (src.startsWith("{@body", j) && /[\s\r\n]/.test(src[j + 6] ?? "")) {
          const close = findMatchingBrace(src, j);
          if (close === -1) break;
          localCodes.push(src.slice(j + 6, close).trim());
          j = close + 1;
          lastEnd = j;
          continue;
        }
        break;
      }
      if (lastEnd > i) {
        flushPlain(i);
        changed = true;
        sharedBodyCodes.push(...localCodes);
        let nextPos = lastEnd;
        while (nextPos < n && /[ \t\r\n]/.test(src[nextPos])) nextPos++;

        // Immediately followed by a DIL block tag?
        if (src[nextPos] === "<" && /[A-Za-z]/.test(src[nextPos + 1] ?? "")) {
          let k = nextPos + 1;
          while (k < n && /[A-Za-z0-9-]/.test(src[k])) k++;
          const tag = src.slice(nextPos + 1, k);
          if (isLikelyDilBlock(src, nextPos, tag)) {
            const tagEnd = findTagEnd(src, nextPos);
            if (tagEnd) {
              let blockEnd = -1;
              if (tagEnd.selfClosing) blockEnd = tagEnd.end + 1;
              else {
                const close = findClosingTag(src, tag, tagEnd.end + 1);
                if (close) blockEnd = close.closeEnd;
              }
              if (blockEnd !== -1) {
                const emitted = convertDilBlock(src.slice(nextPos, blockEnd), sharedBodyCodes, validate, nextId);
                for (const p of emitted) {
                  parts.push(p.type === "text" ? { type: "text", text: `\n\n${p.text}\n\n` } : p);
                }
                i = blockEnd;
                plainStart = i;
                continue;
              }
            }
          }
        }
        // Otherwise just consume the `@body` declarations (persisted in `sharedBodyCodes`)
        i = lastEnd;
        plainStart = i;
        continue;
      }
    }

    // 5. Top-level `{#if ...}...{/if}` or `{#each ...}...{/each}`
    if (
      (sharedBodyCodes.length > 0 && (src.startsWith("{#if", i) || src.startsWith("{#each", i))) ||
      src.startsWith("{#each ", i)
    ) {
      const kind = src.startsWith("{#if", i) ? "if" : "each";
      const endPos = findMatchingDirectiveClose(src, i, kind);
      if (endPos !== -1) {
        const slice = src.slice(i, endPos);
        if (
          sharedBodyCodes.length > 0 ||
          /<(?:box|row|col|card|text|title|caption|badge|checkbox|grid|list-item|table-row)\b/.test(slice)
        ) {
          flushPlain(i);
          changed = true;
          const emitted = convertDilBlock(slice, sharedBodyCodes, validate, nextId);
          for (const p of emitted) {
            parts.push(p.type === "text" ? { type: "text", text: `\n\n${p.text}\n\n` } : p);
          }
          i = endPos;
          plainStart = i;
          continue;
        }
      }
    }

    // 6. Standalone top-level DIL block tag or dropped tag
    if (src[i] === "<" && i + 1 < n && /[A-Za-z]/.test(src[i + 1])) {
      let k = i + 1;
      while (k < n && /[A-Za-z0-9-]/.test(src[k])) k++;
      const tag = src.slice(i + 1, k);
      if (DIL_DROP_TAGS.has(tag)) {
        const tagEnd = findTagEnd(src, i);
        if (tagEnd) {
          let blockEnd = -1;
          if (tagEnd.selfClosing) blockEnd = tagEnd.end + 1;
          else {
            const close = findClosingTag(src, tag, tagEnd.end + 1);
            if (close) blockEnd = close.closeEnd;
            else if (tag === "ImagegenAskUserInput") blockEnd = n;
          }
          if (blockEnd !== -1) {
            appendPlain(i);
            changed = true;
            i = blockEnd;
            plainStart = i;
            continue;
          }
        } else if (tag === "ImagegenAskUserInput") {
          // Truncated ImagegenAskUserInput without closing `/>` or `>`
          appendPlain(i);
          changed = true;
          i = n;
          plainStart = n;
          continue;
        }
      }
      if (isLikelyDilBlock(src, i, tag)) {
        const tagEnd = findTagEnd(src, i);
        if (tagEnd) {
          let blockEnd = -1;
          if (tagEnd.selfClosing) {
            blockEnd = tagEnd.end + 1;
          } else {
            const close = findClosingTag(src, tag, tagEnd.end + 1);
            if (close) blockEnd = close.closeEnd;
          }
          if (blockEnd !== -1) {
            flushPlain(i);
            changed = true;
            const emitted = convertDilBlock(src.slice(i, blockEnd), sharedBodyCodes, validate, nextId);
            for (const p of emitted) {
              parts.push(p.type === "text" ? { type: "text", text: `\n\n${p.text}\n\n` } : p);
            }
            i = blockEnd;
            plainStart = i;
            continue;
          }
        }
      }
    }

    // 7. Top-level inline markdown code span (outside any DIL block) — preserve verbatim
    if (src[i] === "`") {
      let j = i;
      while (j < n && src[j] === "`") j++;
      const ticks = j - i;
      const close = src.indexOf("`".repeat(ticks), j);
      if (close !== -1) {
        const span = src.slice(j, close);
        if (!span.includes("\n\n")) {
          flushPlain(i);
          parts.push({ type: "text", text: src.slice(i, close + ticks), verbatim: true });
          i = close + ticks;
          plainStart = i;
          continue;
        }
      }
      i = j;
      continue;
    }

    i++;
  }

  flushPlain(n);
  return { parts, changed };
}

function cleanStrayLeafTags(text: string): string {
  return text
    .replace(/^[ \t]*<(?:divider|spacer)\b[^>]*\/>[ \t]*$/gm, "")
    .replace(/<badge\b[^>]*>([\s\S]*?)<\/badge>/g, (_m, inner: string) => {
      const t = inner.trim();
      return t ? `\`${t}\`` : "";
    })
    .replace(/^[ \t]*<title\b[^>]*>([\s\S]*?)<\/title>/gm, (_m, inner: string) => {
      const t = inner.trim();
      return t ? `**${t}**` : "";
    })
    .replace(/^[ \t]*<caption\b[^>]*>([\s\S]*?)<\/caption>/gm, (_m, inner: string) => {
      const t = inner.trim();
      if (!t) return "";
      const safe = t.startsWith("*") && !t.endsWith("*") ? `\\${t}` : t;
      return `*${safe}*`;
    })
    .replace(/^[ \t]*<(?:text|label)\b[^>]*>([\s\S]*?)<\/(?:text|label)>/gm, (_m, inner: string) => inner.trim())
    .replace(/<ImagegenAskUserInput\b[\s\S]*?(?:<\/ImagegenAskUserInput>|\/>|$)/g, "")
    .replace(/^[ \t]*<\/(?:box|row|col|card|grid|grid-item)>[ \t]*$/gm, "")
    .replace(/^[ \t]*<(?:box|row|col|card|grid|grid-item)\b(?:\s+(?:gap|flex|align|justify|border|radius|padding|background|width|height|columns|span|clip)\b[^>\n]*)?>[ \t]*$/gm, "")
    .replace(/<svg\b[^>]*viewBox=[\s\S]*?<\/svg>/g, "");
}

/** Merge adjacent text parts and normalize excessive blank lines without altering verbatim code blocks. */
function mergeAdjacentTextParts(parts: ScannedPart[]): ImportedPart[] {
  const out: ImportedPart[] = [];
  let textGroup: { text: string; verbatim: boolean }[] = [];

  const flushTextGroup = () => {
    if (!textGroup.length) return;
    // Coalesce consecutive non-verbatim segments before normalizing blank lines
    const coalesced: { text: string; verbatim: boolean }[] = [];
    for (const seg of textGroup) {
      const prev = coalesced.at(-1);
      if (!seg.verbatim && prev && !prev.verbatim) {
        prev.text += seg.text;
      } else {
        coalesced.push({ ...seg });
      }
    }
    for (const seg of coalesced) {
      if (!seg.verbatim) {
        seg.text = seg.text
          .replace(/[ \t]+\n/g, "\n")
          .replace(/\n{3,}/g, "\n\n");
      }
    }
    const first = coalesced[0];
    if (first && !first.verbatim) {
      first.text = first.text.replace(/^\s+/, "");
    }
    const last = coalesced.at(-1);
    if (last && !last.verbatim) {
      last.text = last.text.replace(/\s+$/, "");
    }
    const combined = coalesced.map((s) => s.text).join("");
    if (combined.trim()) {
      out.push({ type: "text", text: combined });
    }
    textGroup = [];
  };

  for (const part of parts) {
    if (part.type === "text") {
      textGroup.push({ text: part.text, verbatim: Boolean(part.verbatim) });
    } else {
      flushTextGroup();
      out.push(part);
    }
  }
  flushTextGroup();
  return out;
}

/**
 * Convert ChatGPT private DIL widget markup and PUA markers inside an assistant
 * message into clean Markdown + validated native OpenUI (`tool-present_openui`) parts.
 * Leaves code fences, inline code, and native OvertChat citations untouched.
 */
export function convertChatGPTMarkup(
  text: string,
  options: ConvertOptions = {},
): ImportedPart[] {
  if (!text) return [];
  // Cheap fast-path for ordinary messages without ChatGPT PUA markers or DIL syntax
  if (
    !hasChatGPTPua(text) &&
    !text.includes("{@body") &&
    !text.includes("{#each") &&
    !text.includes("{#if") &&
    !/<(?:Chart|card|box|row|col|grid|list|Steps|table|form|WritingBlock|CodeBlock|Entity|Link|Cite|FileCite|MemoryCite|AsyncImage|AsyncImageGroup|MapWidgetV2|StockChart|Rating|ImagegenAskUserInput|icon|badge|title|caption|divider|spacer|svg)\b/.test(
      text,
    )
  ) {
    return [{ type: "text", text }];
  }

  try {
    const validate = options.validateOpenUI ?? validateOpenUIProgram;
    const nextId = () => `chatgpt-openui-${randomUUID()}`;

    const { parts: rawParts, changed } = scanTopLevel(text, validate, nextId);
    if (!changed && rawParts.every((p) => p.type === "text")) {
      return [{ type: "text", text }];
    }
    return mergeAdjacentTextParts(rawParts);
  } catch {
    return [{ type: "text", text }];
  }
}
