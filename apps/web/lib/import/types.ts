import type { UIMessagePart, UIDataTypes, UITools } from "ai";
import type { ChatKind } from "@overtchat/shared";

export type ImportedPart = UIMessagePart<UIDataTypes, UITools>;

/** Reads one entry from the uploaded export archive. */
export type ReadEntry = (name: string) => Uint8Array | undefined;

/** A file attached to an imported message. Bytes are read only when stored, so
 * a large export never sits in memory all at once. */
export type ImportedFile = {
  filename: string;
  mediaType: string | null;
  read: () => Uint8Array | undefined;
};

export type ImportedMessage = {
  sourceId?: string;
  role: "user" | "assistant" | "system";
  parts: ImportedPart[];
  files?: ImportedFile[];
  metadata?: Record<string, unknown>;
  createdAt: Date;
};

export type ImportedChat = {
  title: string;
  kind?: ChatKind;
  createdAt: Date;
  messages: ImportedMessage[];
};

export type ImportFormat = "ours" | "chatgpt" | "claude" | "openwebui";

export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportError";
  }
}
