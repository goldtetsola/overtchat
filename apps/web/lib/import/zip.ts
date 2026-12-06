import "server-only";
import { unzipSync, strFromU8 } from "fflate";
import { MAX_BYTES_IMAGE } from "@/lib/extract";
import { ImportError, type ReadEntry } from "./types";

// Magic bytes for a local file header: "PK\x03\x04".
export function isZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

type ZipExport = {
  data: unknown;
  readEntry: ReadEntry;
};

const SHARD = /(^|\/)conversations-\d+\.json$/i;
// fflate allocates each entry's declared size before inflating, so refuse
// oversized entries before decompressing them. No upload is larger than an image.
const MAX_JSON_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_FILE_ENTRY_BYTES = MAX_BYTES_IMAGE;

function parseEntry(name: string, bytes: Uint8Array): unknown {
  try {
    return JSON.parse(strFromU8(bytes));
  } catch {
    throw new ImportError(`Could not parse ${name} as JSON.`);
  }
}

/**
 * Read the conversations out of an export zip. Claude and older ChatGPT
 * exports hold one `conversations.json`; newer ChatGPT exports split it into
 * `conversations-000.json`, `conversations-001.json`, ... Otherwise fall back
 * to any .json entry. Other entries stay compressed until `readEntry` asks.
 */
export function readZipExport(bytes: Uint8Array): ZipExport {
  const json = unzipSync(bytes, {
    filter: (f) => {
      if (!f.name.toLowerCase().endsWith(".json")) return false;
      if (f.originalSize > MAX_JSON_ENTRY_BYTES) throw new ImportError(`${f.name} is too large to import.`);
      return true;
    },
  });
  const names = Object.keys(json).sort();
  const readEntry = (name: string) =>
    unzipSync(bytes, { filter: (f) => f.name === name && f.originalSize <= MAX_FILE_ENTRY_BYTES })[name];

  const single = names.find((n) => /(^|\/)conversations\.json$/i.test(n));
  if (single) return { data: parseEntry(single, json[single]), readEntry };

  const shards = names.filter((n) => SHARD.test(n));
  if (shards.length) {
    const data = shards.flatMap((n) => {
      const value = parseEntry(n, json[n]);
      if (!Array.isArray(value)) throw new ImportError(`${n} is not a list of conversations.`);
      return value;
    });
    return { data, readEntry };
  }

  const pick = names[0];
  if (!pick) throw new ImportError("No JSON file found in zip.");
  return { data: parseEntry(pick, json[pick]), readEntry };
}
