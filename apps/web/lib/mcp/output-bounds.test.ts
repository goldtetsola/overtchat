import { describe, expect, it } from "vitest";
import {
  boundMcpToolOutput,
  DEFAULT_MCP_OUTPUT_MAX_CHARS,
} from "./output-bounds";

describe("boundMcpToolOutput", () => {
  it("passes through primitives and outputs within the limit untouched", () => {
    expect(boundMcpToolOutput(null)).toBeNull();
    expect(boundMcpToolOutput(undefined)).toBeUndefined();
    expect(boundMcpToolOutput(42)).toBe(42);
    expect(boundMcpToolOutput("short reply")).toBe("short reply");

    const smallMcp = {
      content: [{ type: "text", text: "exact payload" }],
      isError: false,
    };
    expect(boundMcpToolOutput(smallMcp)).toBe(smallMcp);

    const exactBoundary = "a".repeat(DEFAULT_MCP_OUTPUT_MAX_CHARS);
    expect(boundMcpToolOutput(exactBoundary)).toBe(exactBoundary);
  });

  it("bounds a 1.3 MB MCP text payload with head, tail, and actionable notice", () => {
    const headMarker = "HEAD_EMAIL_SUBJECT_12345";
    const tailMarker = "TAIL_EMAIL_SIGNATURE_99999";
    const hugeText = `${headMarker}${"x".repeat(1_300_000)}${tailMarker}`;

    const bounded = boundMcpToolOutput({
      content: [{ type: "text", text: hugeText }],
      isError: false,
    }) as { content: Array<{ type: string; text: string }>; isError: boolean };

    expect(bounded.isError).toBe(false);
    expect(bounded.content).toHaveLength(2);
    expect(bounded.content[0].text).toContain(headMarker);
    expect(bounded.content[0].text).toContain(tailMarker);
    expect(bounded.content[1].text).toContain("Truncated MCP tool output");
    expect(bounded.content[1].text).toContain("Narrow your query");

    const totalText = bounded.content.reduce((n, b) => n + b.text.length, 0);
    expect(totalText).toBeLessThanOrEqual(DEFAULT_MCP_OUTPUT_MAX_CHARS);
  });

  it("preserves small text blocks and image blocks while bounding oversized text, resource.blob, and resource_link", () => {
    const imageBlock = {
      type: "image",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ",
      mimeType: "image/png",
    };
    const bounded = boundMcpToolOutput(
      {
        content: [
          { type: "text", text: "Metadata header: 3 emails found." },
          imageBlock,
          { type: "text", text: `START_${"b".repeat(5_000)}_END` },
          {
            type: "resource",
            resource: {
              uri: "file:///doc.txt",
              text: `RES_START_${"r".repeat(5_000)}_RES_END`,
            },
          },
          {
            type: "resource",
            resource: {
              uri: "file:///huge.bin",
              blob: "Q".repeat(50_000),
            },
          },
          {
            type: "resource_link",
            uri: "https://example.test/huge",
            description: "d".repeat(50_000),
          },
        ],
      },
      1_600,
    ) as {
      content: Array<Record<string, unknown>>;
    };

    expect(bounded.content[0]).toEqual({
      type: "text",
      text: "Metadata header: 3 emails found.",
    });
    expect(bounded.content[1]).toEqual(imageBlock);
    expect(bounded.content[2].text).toContain("START_");
    expect(bounded.content[2].text).toContain("_END");
    const resource = bounded.content[3].resource as { text: string };
    expect(resource.text).toContain("RES_START_");
    expect(resource.text).toContain("_RES_END");
    // Oversized resource.blob and resource_link are bounded into text blocks.
    expect(bounded.content[4].type).toBe("text");
    expect(bounded.content[5].type).toBe("text");

    const totalNonImageChars =
      (bounded.content[0].text as string).length +
      (bounded.content[2].text as string).length +
      resource.text.length +
      (bounded.content[4].text as string).length +
      (bounded.content[5].text as string).length +
      (bounded.content[6].text as string).length;
    expect(totalNonImageChars).toBeLessThanOrEqual(1_600);
  });

  it("strips duplicate structuredContent cleanly without adding a false truncation notice", () => {
    const hugeList = Array.from({ length: 500 }, (_, i) => ({
      id: `msg_${i}`,
      body: "html ".repeat(100),
    }));

    const withText = boundMcpToolOutput(
      {
        content: [{ type: "text", text: "Summary of 500 emails." }],
        structuredContent: hugeList,
      },
      1_000,
    ) as {
      content: Array<{ type: string; text: string }>;
      structuredContent?: unknown;
    };

    expect(withText.structuredContent).toBeUndefined();
    expect(withText.content).toEqual([
      { type: "text", text: "Summary of 500 emails." },
    ]);

    const structuredOnly = boundMcpToolOutput(
      {
        content: [],
        structuredContent: hugeList,
      },
      1_000,
    ) as {
      content: Array<{ type: string; text: string }>;
      structuredContent?: unknown;
    };

    expect(structuredOnly.structuredContent).toBeUndefined();
    expect(structuredOnly.content).toHaveLength(1);
    expect(structuredOnly.content[0].text).toContain("msg_0");
    expect(structuredOnly.content[0].text).toContain("Truncated MCP tool output");
    expect(structuredOnly.content[0].text.length).toBeLessThanOrEqual(1_000);
  });

  it("enforces exact maxChars even just above the boundary and for tiny budgets", () => {
    const justOver = boundMcpToolOutput("x".repeat(1_005), 1_000) as string;
    expect(justOver.length).toBeLessThanOrEqual(1_000);

    const mcpJustOver = boundMcpToolOutput(
      { content: [{ type: "text", text: "x".repeat(1_005) }] },
      1_000,
    ) as { content: Array<{ type: string; text: string }> };
    expect(
      mcpJustOver.content.reduce((sum, b) => sum + b.text.length, 0),
    ).toBeLessThanOrEqual(1_000);

    const tinyMcp = boundMcpToolOutput(
      { content: [{ type: "text", text: "x".repeat(500) }] },
      50,
    ) as { content: Array<{ type: string; text: string }> };
    expect(
      tinyMcp.content.reduce((sum, b) => sum + b.text.length, 0),
    ).toBeLessThanOrEqual(50);
  });

  it("bounds oversized plain strings and heavily-escaped non-MCP objects strictly within maxChars", () => {
    const str = boundMcpToolOutput(`BEGIN_${"z".repeat(5_000)}_FINISH`, 600) as string;
    expect(str).toContain("BEGIN_");
    expect(str).toContain("_FINISH");
    expect(str).toContain("Truncated MCP tool output");
    expect(str.length).toBeLessThanOrEqual(600);

    const obj = boundMcpToolOutput(
      { records: '"quote"\n'.repeat(1_000) },
      600,
    ) as { truncated: boolean; originalChars: number; preview: string; note: string };
    expect(obj.truncated).toBe(true);
    expect(obj.originalChars).toBeGreaterThan(5_000);
    expect(obj.preview).toContain("records");
    expect(obj.preview.length).toBeGreaterThan(100);
    expect(obj.note).toContain("Truncated MCP tool output");
    expect(JSON.stringify(obj).length).toBeLessThanOrEqual(600);

    // Even for tiny budgets, non-MCP objects remain objects (never primitives).
    const tinyObj = boundMcpToolOutput({ records: "x".repeat(500) }, 50);
    expect(typeof tinyObj).toBe("object");
    expect((tinyObj as { truncated: boolean }).truncated).toBe(true);
  });
});
