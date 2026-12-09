import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "overtchat-chatgpt-import-"));
process.env.DATABASE_URL = path.join(directory, "chat.db");
process.env.MIGRATIONS_FOLDER = path.join(__dirname, "../../drizzle");

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const CSV = "name,score\nAda,10";

let importChats: typeof import(".").importChats;
let sqlite: import("better-sqlite3").Database;

beforeAll(async () => {
  const client = await import("../db/client");
  (await import("../db/migrate")).runMigrations();
  sqlite = client.db.$client;
  sqlite.prepare("INSERT INTO user (id, name, email) VALUES ('gold', 'Gold', 'gold@example.com')").run();
  ({ importChats } = await import("."));
});

afterAll(() => {
  sqlite.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

function conversation(title: string, parts: unknown[], attachments: unknown[] = []) {
  return {
    title,
    create_time: 1_700_000_000,
    current_node: "user-1",
    mapping: {
      "user-1": {
        id: "user-1",
        parent: null,
        children: [],
        message: {
          author: { role: "user" },
          create_time: 1_700_000_001,
          content: { content_type: "multimodal_text", parts },
          metadata: { attachments },
        },
      },
    },
  };
}

// The current ChatGPT export: conversations split across numbered files, and
// each uploaded file stored as `<file id>.dat`.
function chatgptExport(): Uint8Array {
  const first = conversation(
    "With files",
    [
      { content_type: "image_asset_pointer", asset_pointer: "sediment://file_img" },
      { content_type: "image_asset_pointer", asset_pointer: "file-service://file-missing" },
      "Look at these",
    ],
    [
      { id: "file-csv", name: "scores.csv", mime_type: "text/csv" },
      { id: "file-zip", name: "bundle.zip", mimeType: "application/zip" },
    ],
  );
  const second = conversation("Second shard", ["Just text"]);
  return zipSync({
    "conversations-000.json": strToU8(JSON.stringify([first])),
    "conversations-001.json": strToU8(JSON.stringify([second])),
    "file_img.dat": PNG,
    "file-csv.dat": strToU8(CSV),
    "file-zip.dat": Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0]),
  });
}

function storedUploads(): string[] {
  return fs.readdirSync(path.join(directory, "uploads"));
}

describe("ChatGPT export import", () => {
  it("imports every shard with the files the export carries", async () => {
    const result = await importChats("gold", chatgptExport());

    expect(result).toMatchObject({
      format: "chatgpt",
      importedChats: 2,
      importedMessages: 2,
      importedFiles: 2,
      skippedFiles: 2,
    });
    const titles = sqlite.prepare("SELECT title FROM chats WHERE user_id = 'gold' ORDER BY title").all();
    expect(titles).toEqual([{ title: "Second shard" }, { title: "With files" }]);

    const { parts } = sqlite
      .prepare("SELECT m.parts FROM messages m JOIN chats c ON c.id = m.chat_id WHERE c.title = 'With files'")
      .get() as { parts: string };
    const [csv, zip, image, missing, text] = JSON.parse(parts);
    expect(image).toMatchObject({ type: "file", mediaType: "image/png", filename: "image" });
    expect(missing).toEqual({ type: "text", text: "[Attachment not imported: image]" });
    expect(csv).toMatchObject({ type: "file", mediaType: "text/csv", filename: "scores.csv" });
    expect(zip).toEqual({ type: "text", text: "[Attachment not imported: bundle.zip]" });
    expect(text).toEqual({ type: "text", text: "Look at these" });

    const uploadOf = (url: string) => {
      const id = url.replace("/api/uploads/", "");
      const row = sqlite.prepare("SELECT category, extracted_text FROM uploads WHERE id = ? AND user_id = 'gold'").get(id);
      return { row, bytes: fs.readFileSync(path.join(directory, "uploads", id)) };
    };
    const storedImage = uploadOf(image.url);
    expect(storedImage.row).toEqual({ category: "image", extracted_text: null });
    expect(new Uint8Array(storedImage.bytes)).toEqual(PNG);
    expect(uploadOf(csv.url).row).toEqual({ category: "spreadsheet", extracted_text: CSV });
  });

  it("skips a file that cannot be read or exceeds the upload size cap", async () => {
    const hugePng = new Uint8Array(21 * 1024 * 1024);
    hugePng.set(PNG);
    const exported = zipSync({
      "conversations-000.json": strToU8(
        JSON.stringify([
          conversation("Bad files", ["See attached"], [
            { id: "file-docx", name: "broken.docx" },
            { id: "file-huge", name: "huge.png", mimeType: "image/png" },
          ]),
        ]),
      ),
      // A zip, but not a Word document: the parser throws its own error.
      "file-docx.dat": zipSync({ "a.txt": strToU8("hello") }),
      "file-huge.dat": hugePng,
    });

    const result = await importChats("gold", exported);

    expect(result).toMatchObject({ importedChats: 1, importedFiles: 0, skippedFiles: 2 });
    const { parts } = sqlite
      .prepare("SELECT m.parts FROM messages m JOIN chats c ON c.id = m.chat_id WHERE c.title = 'Bad files'")
      .get() as { parts: string };
    expect(JSON.parse(parts)).toEqual([
      { type: "text", text: "[Attachment not imported: broken.docx]" },
      { type: "text", text: "[Attachment not imported: huge.png]" },
      { type: "text", text: "See attached" },
    ]);
  });

  it("keeps imported files through the startup orphan sweep", async () => {
    // Imported uploads carry their original 2023 dates, so the sweep's 24-hour
    // grace period does not protect them; only their message references do.
    const imported = sqlite.prepare("SELECT id FROM uploads WHERE user_id = 'gold'").all() as { id: string }[];
    expect(imported.length).toBeGreaterThan(0);
    sqlite
      .prepare(
        "INSERT INTO uploads (id, user_id, filename, media_type, category, size, created_at) VALUES ('orphan', 'gold', 'old.txt', 'text/plain', 'text', 1, 0)",
      )
      .run();
    fs.writeFileSync(path.join(directory, "uploads", "orphan"), "x");

    await (await import("../db/uploads")).sweepOrphanedUploads();

    const remaining = sqlite.prepare("SELECT id FROM uploads WHERE user_id = 'gold'").all();
    expect(remaining).toEqual(expect.arrayContaining(imported));
    expect(remaining).toHaveLength(imported.length);
    expect(storedUploads()).not.toContain("orphan");
  });

  it("leaves no stored files behind when the database write fails", async () => {
    const before = storedUploads();
    // chats.user_id references user.id, so an unknown user fails the insert.
    await expect(importChats("nobody", chatgptExport())).rejects.toThrow();
    expect(storedUploads()).toEqual(before);
    expect(sqlite.prepare("SELECT count(*) AS n FROM uploads WHERE user_id = 'nobody'").get()).toEqual({ n: 0 });
  });

  it("converts assistant ChatGPT widget markup while leaving user text untouched and updates search", async () => {
    const widgetConv = {
      title: "Widget import",
      create_time: 1_700_000_100,
      current_node: "asst-1",
      mapping: {
        "user-1": {
          id: "user-1",
          parent: null,
          children: ["asst-1"],
          message: {
            author: { role: "user" },
            create_time: 1_700_000_101,
            content: {
              content_type: "text",
              parts: ["Keep raw user tag <badge>UserTag</badge> untouched"],
            },
          },
        },
        "asst-1": {
          id: "asst-1",
          parent: "user-1",
          children: [],
          message: {
            author: { role: "assistant" },
            create_time: 1_700_000_102,
            content: {
              content_type: "text",
              parts: [
                "Summary\n\n<Chart content={{\"chartType\":\"bar\",\"meta\":{\"title\":\"Costs\"},\"xKey\":\"k\",\"series\":[{\"dataKey\":\"v\",\"label\":\"GBP\"}],\"data\":[{\"k\":\"Gym\",\"v\":1200}]}} />\n\nDone\ue200cite\ue202turn0search0\ue201",
              ],
            },
          },
        },
      },
    };

    const result = await importChats("gold", strToU8(JSON.stringify([widgetConv])));
    expect(result.importedChats).toBe(1);

    const rows = sqlite
      .prepare(
        "SELECT m.id, m.role, m.parts FROM messages m JOIN chats c ON c.id = m.chat_id WHERE c.title = ? ORDER BY m.created_at",
      )
      .all("Widget import") as { id: string; role: string; parts: string }[];
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0].parts)).toEqual([
      { type: "text", text: "Keep raw user tag <badge>UserTag</badge> untouched" },
    ]);

    const asstParts = JSON.parse(rows[1].parts) as Array<{ type: string; text?: string; input?: { ui: string; text: string } }>;
    expect(asstParts.some((p) => p.type === "tool-present_openui")).toBe(true);
    expect(asstParts.filter((p) => p.type === "text").map((p) => p.text).join("\n")).not.toContain("\ue200");

    const fts = sqlite
      .prepare("SELECT content FROM messages_fts WHERE message_id = ?")
      .get(rows[1].id) as { content: string } | undefined;
    expect(fts?.content).toContain("Costs");
    expect(fts?.content).toContain("Gym");
  });
});
