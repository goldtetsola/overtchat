export const DEFAULT_MCP_OUTPUT_MAX_CHARS = 64_000;

const HEAD_RATIO = 0.8;
const ELLIPSIS = "\n...\n";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeJsonStringify(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

function truncationNotice(keptChars: number, originalChars: number): string {
  const omittedChars = Math.max(0, originalChars - keptChars);
  return `[Truncated MCP tool output: kept ${keptChars} of ${originalChars} characters (${omittedChars} omitted). Narrow your query, reduce result limits, or request only specific IDs or fields.]`;
}

/** Exact upper bound on notice length for any keptChars in [0, originalChars]. */
function maxNoticeLength(originalChars: number): number {
  const digits = "9".repeat(String(originalChars).length);
  return `[Truncated MCP tool output: kept ${digits} of ${digits} characters (${digits} omitted). Narrow your query, reduce result limits, or request only specific IDs or fields.]`
    .length;
}

function headTailSlice(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= ELLIPSIS.length + 1) return text.slice(0, maxChars);

  const bodyBudget = maxChars - ELLIPSIS.length;
  const headChars = Math.max(1, Math.floor(bodyBudget * HEAD_RATIO));
  const tailChars = bodyBudget - headChars;
  return `${text.slice(0, headChars)}${ELLIPSIS}${text.slice(-tailChars)}`;
}

function truncateTextWithNotice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const noticeLimit = maxNoticeLength(text.length);
  const contentBudget = Math.max(0, maxChars - noticeLimit - 2);
  if (contentBudget === 0) {
    return truncationNotice(0, text.length).slice(0, Math.max(0, maxChars));
  }

  const sliced = headTailSlice(text, contentBudget);
  const keptChars = Math.max(
    0,
    sliced.length - (sliced.includes(ELLIPSIS) ? ELLIPSIS.length : 0),
  );
  return `${sliced}\n\n${truncationNotice(keptChars, text.length)}`;
}

/** Water-filling allocation: small blocks stay intact; oversized blocks share the rest. */
function allocateBudgets(lengths: number[], totalBudget: number): number[] {
  const budgets = new Array<number>(lengths.length).fill(0);
  const order = lengths
    .map((length, index) => ({ length, index }))
    .sort((a, b) => a.length - b.length);

  let remainingBudget = Math.max(0, totalBudget);
  let remainingCount = order.length;

  for (const { length, index } of order) {
    const share = Math.floor(remainingBudget / remainingCount);
    const allocated = Math.min(length, share);
    budgets[index] = allocated;
    remainingBudget -= allocated;
    remainingCount -= 1;
  }

  return budgets;
}

type BoundedContentEntry =
  | { kind: "text"; contentIndex: number; text: string }
  | { kind: "resource"; contentIndex: number; text: string }
  | { kind: "serialized"; contentIndex: number; text: string };

/**
 * Collects every content block that @ai-sdk/mcp turns into text tokens.
 * Only `type: "image"` becomes a binary file part in `@ai-sdk/mcp`; all other
 * blocks (`text`, `resource` with `text` or `blob`, `resource_link`, `audio`,
 * or unknown objects) serialize as text in model context and SQLite.
 */
function collectMcpContentEntries(content: unknown[]): BoundedContentEntry[] {
  const entries: BoundedContentEntry[] = [];
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    if (isRecord(block) && block.type === "image") continue;

    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      entries.push({ kind: "text", contentIndex: i, text: block.text });
    } else if (
      isRecord(block) &&
      block.type === "resource" &&
      isRecord(block.resource) &&
      typeof block.resource.text === "string" &&
      block.resource.blob === undefined
    ) {
      entries.push({
        kind: "resource",
        contentIndex: i,
        text: block.resource.text,
      });
    } else {
      entries.push({
        kind: "serialized",
        contentIndex: i,
        text: safeJsonStringify(block),
      });
    }
  }
  return entries;
}

function boundMcpCallToolResult(
  result: Record<string, unknown> & { content: unknown[] },
  maxChars: number,
): Record<string, unknown> {
  const entries = collectMcpContentEntries(result.content);
  const contentTextChars = entries.reduce(
    (sum, entry) => sum + entry.text.length,
    0,
  );
  const structuredJson =
    result.structuredContent !== undefined
      ? safeJsonStringify(result.structuredContent)
      : undefined;
  const metaJson =
    result._meta !== undefined ? safeJsonStringify(result._meta) : undefined;

  const knownKeys = new Set([
    "content",
    "isError",
    "structuredContent",
    "_meta",
  ]);
  const extraEntries = Object.entries(result).filter(
    ([key]) => !knownKeys.has(key),
  );
  const extraJson =
    extraEntries.length > 0
      ? safeJsonStringify(Object.fromEntries(extraEntries))
      : undefined;

  const totalChars =
    contentTextChars +
    (structuredJson?.length ?? 0) +
    (metaJson?.length ?? 0) +
    (extraJson?.length ?? 0);
  if (totalChars <= maxChars) return result;

  // Drop oversized auxiliary fields first. MCP `structuredContent` mirrors
  // `content` text for machine consumers and is ignored by `@ai-sdk/mcp` when
  // `content` is an array.
  const auxBudget = Math.min(2_000, Math.floor(maxChars * 0.1));
  const keepMeta = metaJson !== undefined && metaJson.length <= auxBudget;
  const keepExtra = extraJson !== undefined && extraJson.length <= auxBudget;
  const auxReserved =
    (keepMeta ? metaJson.length : 0) + (keepExtra ? extraJson.length : 0);

  const stripAuxiliary = (next: Record<string, unknown>) => {
    delete next.structuredContent;
    if (!keepMeta) delete next._meta;
    if (!keepExtra) {
      for (const [key] of extraEntries) delete next[key];
    }
    return next;
  };

  const effectiveBudget = Math.max(0, maxChars - auxReserved);

  if (entries.length === 0 && structuredJson !== undefined) {
    const boundedText = truncateTextWithNotice(structuredJson, effectiveBudget);
    return stripAuxiliary({
      ...result,
      content: [...result.content, { type: "text", text: boundedText }],
    });
  }

  // If all content blocks already fit once duplicate/oversized auxiliary fields
  // are removed, return content untouched without a misleading truncation note.
  if (contentTextChars <= effectiveBudget) {
    return stripAuxiliary({ ...result });
  }

  const noticeLimit = maxNoticeLength(contentTextChars);
  if (effectiveBudget <= noticeLimit + 2) {
    return stripAuxiliary({
      ...result,
      content: [
        ...result.content.filter(
          (block) => isRecord(block) && block.type === "image",
        ),
        {
          type: "text",
          text: truncationNotice(0, contentTextChars).slice(0, effectiveBudget),
        },
      ],
    });
  }

  const textBudget = effectiveBudget - noticeLimit - 2;
  const budgets = allocateBudgets(
    entries.map((entry) => entry.text.length),
    textBudget,
  );

  let keptChars = 0;
  const boundedContent = [...result.content];
  entries.forEach((entry, index) => {
    const budget = budgets[index] ?? 0;
    const block = boundedContent[entry.contentIndex];

    if (entry.text.length <= budget) {
      keptChars += entry.text.length;
      return;
    }

    const sliced = headTailSlice(entry.text, budget);
    keptChars += Math.max(
      0,
      sliced.length - (sliced.includes(ELLIPSIS) ? ELLIPSIS.length : 0),
    );

    if (entry.kind === "text" && isRecord(block)) {
      boundedContent[entry.contentIndex] = { ...block, text: sliced };
    } else if (
      entry.kind === "resource" &&
      isRecord(block) &&
      isRecord(block.resource)
    ) {
      boundedContent[entry.contentIndex] = {
        ...block,
        resource: { ...block.resource, text: sliced },
      };
    } else {
      boundedContent[entry.contentIndex] = { type: "text", text: sliced };
    }
  });

  boundedContent.push({
    type: "text",
    text: truncationNotice(keptChars, contentTextChars),
  });

  return stripAuxiliary({
    ...result,
    content: boundedContent,
  });
}

function boundArbitraryObject(
  serialized: string,
  maxChars: number,
): Record<string, unknown> {
  const noticeLimit = maxNoticeLength(serialized.length);
  const envelopeOverhead =
    safeJsonStringify({
      truncated: true,
      originalChars: serialized.length,
      preview: "",
      note: "",
    }).length + noticeLimit;

  if (maxChars <= envelopeOverhead + 8) {
    return {
      truncated: true,
      originalChars: serialized.length,
      note: truncationNotice(0, serialized.length),
    };
  }

  let previewBudget = maxChars - envelopeOverhead;
  while (previewBudget > 0) {
    const preview = headTailSlice(serialized, previewBudget);
    const keptChars = Math.max(
      0,
      preview.length - (preview.includes(ELLIPSIS) ? ELLIPSIS.length : 0),
    );
    const candidate = {
      truncated: true,
      originalChars: serialized.length,
      preview,
      note: truncationNotice(keptChars, serialized.length),
    };
    const encodedLength = safeJsonStringify(candidate).length;
    if (encodedLength <= maxChars) return candidate;
    const overshoot = encodedLength - maxChars;
    // Shrink gently (at most half the escaped overshoot) so heavily-escaped
    // JSON payloads keep ~50% of the budget instead of collapsing in one step.
    const step = Math.max(16, Math.ceil(overshoot / 2));
    previewBudget = Math.max(0, previewBudget - step);
  }

  return {
    truncated: true,
    originalChars: serialized.length,
    note: truncationNotice(0, serialized.length),
  };
}

/**
 * Bounds any MCP tool execution output before it enters model context or
 * SQLite message history. `image` blocks pass through untouched so binary
 * image data is never corrupted.
 */
export function boundMcpToolOutput(
  output: unknown,
  maxChars = DEFAULT_MCP_OUTPUT_MAX_CHARS,
): unknown {
  if (output === null || output === undefined) return output;
  if (typeof output === "string") {
    return truncateTextWithNotice(output, maxChars);
  }
  if (typeof output !== "object") return output;

  if (isRecord(output) && Array.isArray(output.content)) {
    return boundMcpCallToolResult(
      output as Record<string, unknown> & { content: unknown[] },
      maxChars,
    );
  }

  const serialized = safeJsonStringify(output);
  if (serialized.length <= maxChars) return output;
  return boundArbitraryObject(serialized, maxChars);
}
