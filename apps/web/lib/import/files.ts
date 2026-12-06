import "server-only";
import fs from "node:fs";
import type { uploads } from "@/lib/db/schema";
import { uploadPath } from "@/lib/db/uploads";
import { extractFile, uploadSizeCap } from "@/lib/extract";
import { detectImageMediaType } from "@/lib/image-content";
import type { ImportedChat, ImportedFile, ImportedPart } from "./types";

export type StoredFiles = {
  chats: ImportedChat[];
  uploads: (typeof uploads.$inferInsert)[];
  skipped: number;
};

function mediaTypeOf(file: ImportedFile, bytes: Uint8Array): string {
  const declared = file.mediaType === "application/octet-stream" ? null : file.mediaType;
  return (
    detectImageMediaType(bytes) ??
    declared ??
    (/\.pdf$/i.test(file.filename) ? "application/pdf" : "application/octet-stream")
  );
}

/**
 * Write each imported file to upload storage, under the upload route's size
 * and type rules, and turn it into a file part. Files the export lacks or
 * the upload rules reject become a short text note instead. The caller inserts
 * the returned upload rows, and calls `removeStoredFiles` if that fails.
 */
export async function storeImportedFiles(
  userId: string,
  imported: ImportedChat[],
): Promise<StoredFiles> {
  const rows: StoredFiles["uploads"] = [];
  let skipped = 0;

  async function store(file: ImportedFile, createdAt: Date): Promise<ImportedPart> {
    const skip = (): ImportedPart => {
      skipped++;
      return { type: "text", text: `[Attachment not imported: ${file.filename}]` };
    };
    const bytes = file.read();
    if (!bytes) return skip();
    const mediaType = mediaTypeOf(file, bytes);
    if (bytes.byteLength > uploadSizeCap(mediaType, file.filename)) return skip();
    let result;
    try {
      result = await extractFile({
        buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        filename: file.filename,
        mediaType,
      });
    } catch {
      // As in the upload route, any file that fails to read is rejected alone.
      return skip();
    }
    const id = crypto.randomUUID();
    fs.writeFileSync(uploadPath(id), bytes);
    rows.push({
      id,
      userId,
      filename: file.filename,
      mediaType: result.mediaType,
      category: result.category,
      size: bytes.byteLength,
      pageCount: result.pageCount,
      extractedText: result.text,
      truncated: result.truncated,
      createdAt,
    });
    return { type: "file", mediaType: result.mediaType, filename: file.filename, url: `/api/uploads/${id}` };
  }

  try {
    const chats: ImportedChat[] = [];
    for (const chat of imported) {
      const messages = [];
      for (const { files, ...msg } of chat.messages) {
        const fileParts: ImportedPart[] = [];
        for (const file of files ?? []) fileParts.push(await store(file, msg.createdAt));
        messages.push({ ...msg, parts: [...fileParts, ...msg.parts] });
      }
      chats.push({ ...chat, messages });
    }
    return { chats, uploads: rows, skipped };
  } catch (err) {
    removeStoredFiles(rows);
    throw err;
  }
}

export function removeStoredFiles(rows: StoredFiles["uploads"]): void {
  for (const row of rows) fs.rmSync(uploadPath(row.id), { force: true });
}
