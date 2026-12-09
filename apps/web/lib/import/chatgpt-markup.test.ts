import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { OPENUI_TOOL_PART_TYPE } from "@overtchat/shared";
import { validateOpenUIProgram } from "../openui/tools";
import { cleanChatGPTPua, convertChatGPTMarkup } from "./chatgpt-markup";

describe("cleanChatGPTPua", () => {
  it("extracts readable text from ChatGPT PUA markers and drops citations", () => {
    const input =
      'Try \ue200entity\ue202["place","GymBox","gym"]\ue201 or \ue200url\ue202GOV.UK\ue202https://www.gov.uk\ue201\ue200cite\ue202turn0search0\ue201 and \ue200memcite\ue201.';
    expect(cleanChatGPTPua(input)).toBe(
      "Try GymBox or [GOV.UK](https://www.gov.uk) and.",
    );
  });

  it("converts genui math widgets, products, and business maps to markdown", () => {
    const math =
      '\ue200genui\ue202{"math_block_widget_always_prefetch_v2":{"content":"E = mc^2"}}\ue201';
    expect(cleanChatGPTPua(math)).toContain("$$\nE = mc^2\n$$");

    const prod =
      '\ue200product\ue202{"product_name":"Kettlebell","merchant_name":"Rogue","price":"£45"}\ue201';
    expect(cleanChatGPTPua(prod)).toBe("**Kettlebell** (Rogue, £45)");

    const map =
      '\ue200businesses_map\ue202{"name":"Cafe Nero","location":"Soho","description":"Coffee"}\ue201';
    expect(cleanChatGPTPua(map)).toContain("- **Cafe Nero** (Soho) — Coffee");
  });

  it("leaves native OvertChat empty-kind PUA citations untouched", () => {
    const native = "Fact from web search.\ue200\ue202turn0search1\ue201";
    expect(cleanChatGPTPua(native)).toBe(native);
  });

  it("preserves nested markdown list indentation when cleaning PUA citations", () => {
    const input = "- Parent item\ue200cite\ue202turn0search0\ue201\n  - Nested child\n    - Deep child";
    expect(cleanChatGPTPua(input)).toBe("- Parent item\n  - Nested child\n    - Deep child");
  });
});

describe("convertChatGPTMarkup", () => {
  it("rebuilds interactive DIL calculator into a valid native OpenUI card", () => {
    const gymMarkup = [
      "Here is a quick calculator:",
      "",
      "{@body const [monthly, setMonthly] = DIL.useState('100');}",
      "{@body const [band, setBand] = DIL.useState('40');}",
      "{@body const annual = Number(monthly) * 12;}",
      "{@body const tax = annual * (Number(band) / 100);}",
      "{@body const fmt = (n) => '£' + Math.round(n).toLocaleString('en-GB');}",
      "<card>",
      "  <title>Gym Tax Calculator</title>",
      "  <label>Monthly fee (£)</label>",
      '  <input inputType="number" value={monthly} onChange={(e) => setMonthly(e.target.value)} />',
      "  <label>Tax band</label>",
      '  <select value={band} options={[{value:"20",label:"Basic (20%)"},{value:"40",label:"Higher (40%)"}]} />',
      "  <row><text>Annual cost</text><text>{fmt(annual)}</text></row>",
      "  <row><text>Estimated tax</text><text>{fmt(tax)}</text></row>",
      "</card>",
    ].join("\n");

    const parts = convertChatGPTMarkup(gymMarkup);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toEqual({ type: "text", text: "Here is a quick calculator:" });
    expect(parts[1].type).toBe(OPENUI_TOOL_PART_TYPE);

    const uiPart = parts[1] as { input: { ui: string; text: string } };
    expect(() => validateOpenUIProgram(uiPart.input.ui)).not.toThrow();
    expect(uiPart.input.ui).toContain("$monthly");
    expect(uiPart.input.ui).toContain("$band");
    expect(uiPart.input.ui).toContain("Gym Tax Calculator");
    expect(uiPart.input.text).toContain("Annual cost");
  });

  it("rebuilds <Chart> into a valid native OpenUI chart card", () => {
    const chartMarkup = `<Chart content={{"chartType":"bar","meta":{"title":"Macros","description":"Per slice"},"xKey":"name","series":[{"dataKey":"grams","label":"Grams","valueSuffix":"g"}],"data":[{"name":"Carbs","grams":34},{"name":"Protein","grams":5}]}} />`;

    const parts = convertChatGPTMarkup(chartMarkup);
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe(OPENUI_TOOL_PART_TYPE);

    const uiPart = parts[0] as { input: { ui: string; text: string } };
    expect(() => validateOpenUIProgram(uiPart.input.ui)).not.toThrow();
    expect(uiPart.input.ui).toContain("BarChart");
    expect(uiPart.input.ui).toContain("Macros");
    expect(uiPart.input.text).toContain("| Carbs | 34g |");
  });

  it("rebuilds sectioned checklists into a valid native OpenUI CheckBoxGroup card", () => {
    const checklist = [
      "<card>",
      "  <title>Sweet Potato Bread Prep</title>",
      "  <text>**Dry ingredients**</text>",
      "  <checkbox>Flour</checkbox>",
      "  <checkbox>Cinnamon</checkbox>",
      "  <text>**Wet ingredients**</text>",
      "  <checkbox>Roasted sweet potato</checkbox>",
      "</card>",
    ].join("\n");

    const parts = convertChatGPTMarkup(checklist);
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe(OPENUI_TOOL_PART_TYPE);

    const uiPart = parts[0] as { input: { ui: string; text: string } };
    expect(() => validateOpenUIProgram(uiPart.input.ui)).not.toThrow();
    expect(uiPart.input.ui).toContain("CheckBoxGroup");
    expect(uiPart.input.ui).toContain("Dry ingredients");
    expect(uiPart.input.ui).toContain("Wet ingredients");
    expect(uiPart.input.text).toContain("- [ ] Flour");
  });

  it("converts static DIL boxes, badges, tables, WritingBlock, and CodeBlock to clean markdown", () => {
    const input = [
      "<box><row><text>Status</text><badge>Active</badge></row></box>",
      "",
      "<table><table-row><table-cell>Item</table-cell><table-cell>Cost</table-cell></table-row><table-row><table-cell>Gym</table-cell><table-cell>£80</table-cell></table-row></table>",
      "",
      "<WritingBlock>",
      "Draft email:",
      "```txt",
      "Hello team",
      "```",
      "</WritingBlock>",
      "",
      '<CodeBlock language="ts">const x = 1;</CodeBlock>',
    ].join("\n");

    const parts = convertChatGPTMarkup(input);
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe("text");
    const out = (parts[0] as { text: string }).text;

    expect(out).toContain("**Status** `Active`");
    expect(out).toContain("| Item | Cost |");
    expect(out).toContain("| Gym | £80 |");
    expect(out).toContain("> Draft email:");
    expect(out).toContain("```ts\nconst x = 1;\n```");
    expect(out).not.toMatch(/<(?:box|row|badge|table|WritingBlock|CodeBlock)\b/);
  });

  it("converts ChatGPT <Entity> and <Link url=...> while preserving React <Link href=...> and dropping broken widgets", () => {
    const input = [
      'Visit <Entity value="HMRC" /> via <Link url="https://gov.uk" title="GOV.UK" />.<Cite refs={["turn0search0"]} /><MemoryCite /><AsyncImage src="x" />',
      "",
      'In React you write `<Link href="/home">Home</Link>` or plain <Link href="/about">About</Link>.',
      "",
      '<ImagegenAskUserInput questions={[{"type":"free_text","question":"Truncated',
    ].join("\n");

    const parts = convertChatGPTMarkup(input);
    expect(parts).toHaveLength(1);
    const out = (parts[0] as { text: string }).text;

    expect(out).toContain("Visit HMRC via [GOV.UK](https://gov.uk).");
    expect(out).toContain('`<Link href="/home">Home</Link>`');
    expect(out).toContain('<Link href="/about">About</Link>');
    expect(out).not.toContain("Cite");
    expect(out).not.toContain("AsyncImage");
    expect(out).not.toContain("ImagegenAskUserInput");
  });

  it("preserves fenced code blocks and inline code spans verbatim, and cleans PUA markers after a closing fence", () => {
    const input = [
      "```tsx",
      '<box><badge>Keep me</badge></box>',
      "``` \ue200cite\ue202turn0search0\ue201",
      "",
      "Inline `<Chart content={{}} />` stays intact.",
    ].join("\n");

    const parts = convertChatGPTMarkup(input);
    expect(parts).toHaveLength(1);
    const out = (parts[0] as { text: string }).text;

    expect(out).toContain("<box><badge>Keep me</badge></box>");
    expect(out).toContain("`<Chart content={{}} />`");
    expect(out).not.toContain("\ue200");
  });

  it("falls back cleanly to markdown when OpenUI validation fails", () => {
    const chartMarkup = `<Chart content={{"chartType":"bar","meta":{"title":"Sales"},"xKey":"q","series":[{"dataKey":"v","label":"Rev"}],"data":[{"q":"Q1","v":10}]}} />`;
    const parts = convertChatGPTMarkup(chartMarkup, {
      validateOpenUI: () => {
        throw new Error("invalid program");
      },
    });
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe("text");
    expect((parts[0] as { text: string }).text).toContain("**Sales**");
    expect((parts[0] as { text: string }).text).toContain("| Q1 | 10 |");
  });

  it("is strictly idempotent across captions containing dropped citations", () => {
    const input =
      '| Hotel | Time |\n| --- | --- |\n| Test | 12 pm |\n\n<caption>*Note with citation <Cite refs={["t1"]} /> </caption>';
    const pass1 = convertChatGPTMarkup(input);
    const pass2 = pass1.flatMap((p) =>
      p.type === "text" ? convertChatGPTMarkup(p.text) : [p],
    );
    expect(pass2).toEqual(pass1);
    expect((pass1[0] as { text: string }).text).not.toContain("<caption");
    expect((pass1[0] as { text: string }).text).toContain("*\\*Note with citation*");
  });

  it("avoids duplicate slider labels, uses continuous mode for off-step initial values, and keeps emphasis intact", () => {
    const sliderMarkup = [
      "{@body const [cost, setCost] = DIL.useState(1200);}",
      "<card>",
      "  <title>Cost Model</title>",
      "  <label>Operating costs</label>",
      "  <row><text>Current</text><text>**<text>£{cost}</text>**</text></row>",
      "  <slider min={0} max={8000} step={250} value={cost} onChange={setCost} />",
      "  <row><text>Annual</text><text>£{cost * 12}</text></row>",
      "</card>",
    ].join("\n");

    const parts = convertChatGPTMarkup(sliderMarkup);
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe(OPENUI_TOOL_PART_TYPE);

    const uiPart = parts[0] as { input: { ui: string; text: string } };
    expect(() => validateOpenUIProgram(uiPart.input.ui)).not.toThrow();
    expect(uiPart.input.ui).toContain('Slider("cost", "continuous", 0, 8000, 250, [1200], "Operating costs", null, $cost)');
    expect(uiPart.input.ui).toContain('FormControl("", ctrl_0)');
    expect(uiPart.input.text).not.toContain("** — ");
  });

  it("is a strict byte-for-byte no-op on native OvertChat messages with citations, prose spacing, and multi-blank-line code", () => {
    const nativeMsg = [
      "What is `a ? b : c` in Python ? Check this:\ue200\ue202turn0search0\ue201",
      "",
      "Line with hard break  ",
      "Next line.",
      "",
      "```python",
      "def first():",
      "    return 1",
      "",
      "",
      "def second():",
      "    return '<svg><title>keep</title></svg>'",
      "```",
    ].join("\n");

    const parts = convertChatGPTMarkup(nativeMsg);
    expect(parts).toEqual([{ type: "text", text: nativeMsg }]);
  });

  it("preserves indented fenced code blocks inside lists even across blank lines", () => {
    const input = [
      "1. Install the widget:\ue200cite\ue202turn0search0\ue201",
      "",
      "   ```tsx",
      "   export function Demo() {",
      "",
      '     return <svg viewBox="0 0 10 10"><title>Icon</title><Chart /></svg>;',
      "   }",
      "   ```",
      "",
      "2. Done.",
    ].join("\n");

    const parts = convertChatGPTMarkup(input);
    expect(parts).toHaveLength(1);
    const out = (parts[0] as { text: string }).text;
    expect(out).not.toContain("\ue200");
    expect(out).toContain('<svg viewBox="0 0 10 10"><title>Icon</title><Chart /></svg>');
    expect(out).toContain("   ```tsx\n   export function Demo() {\n\n");
  });

  it("does not crash or hang on infinite arrow recursion, empty reduce, or throwing object coercions", () => {
    const hostile = [
      "{@body const f = (n) => f(n);}",
      "{@body const bad = { toString: 1, valueOf: 1 };}",
      "{@body const empty = [].reduce((a, b) => a + b);}",
      "<box><text>{f(1)} {`${bad}`} {bad + 1} {bad == 1} {empty}</text></box>",
    ].join("\n");

    const parts = convertChatGPTMarkup(hostile);
    expect(Array.isArray(parts)).toBe(true);
  });

  it("finishes quickly on malformed unclosed container tags with many repeated attribute keywords", () => {
    const pathological = `<box${" gap".repeat(40)} unclosed`;
    const started = Date.now();
    const parts = convertChatGPTMarkup(pathological);
    expect(Date.now() - started).toBeLessThan(200);
    expect(parts).toEqual([{ type: "text", text: pathological }]);
  });

  it("generates distinct toolCallId values across calls", () => {
    const chartMarkup = `<Chart content={{"chartType":"bar","meta":{"title":"Sales"},"xKey":"q","series":[{"dataKey":"v","label":"Rev"}],"data":[{"q":"Q1","v":10}]}} />`;
    const first = convertChatGPTMarkup(chartMarkup)[0] as { toolCallId: string };
    const second = convertChatGPTMarkup(chartMarkup)[0] as { toolCallId: string };
    expect(first.toolCallId).toMatch(/^chatgpt-openui-/);
    expect(second.toolCallId).toMatch(/^chatgpt-openui-/);
    expect(first.toolCallId).not.toBe(second.toolCallId);
  });

  it("drops unsafe Link URL schemes instead of emitting markdown javascript: links", () => {
    const input =
      'Click <Link url="javascript:alert(1)" title="Bad" /> or <Link url="//evil.example" title="ProtoRel" /> or <box><Link url="javascript:void(0)" title="Also bad" /></box>';
    const parts = convertChatGPTMarkup(input);
    const out = (parts[0] as { text: string }).text;
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("(//evil.example)");
    expect(out).toContain("Bad");
    expect(out).toContain("ProtoRel");
    expect(out).toContain("Also bad");
  });
});
