import type { UIDataTypes, UIMessagePart, UITools } from "ai";

// Rewrites stored assistant messages that still contain raw ChatGPT private
// widget markup or PUA markers into clean Markdown + native OpenUI cards, and
// refreshes `messages_fts` for every changed row.
//
// Safe by default (dry-run). Run from apps/web with DATABASE_URL set:
//   npm run clean:chatgpt-markup -- --dry-run
//   npm run clean:chatgpt-markup -- --apply
type AnyPart = UIMessagePart<UIDataTypes, UITools>;

interface RewriteItem {
  id: string;
  chatId: string;
  userId: string;
  nextParts: AnyPart[];
  openUICardsAdded: number;
}

async function main() {
  const args = process.argv.slice(2);
  let apply = false;
  for (const arg of args) {
    if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") apply = false;
    else {
      throw new Error(
        `Unknown argument: ${arg}\nUsage: npm run clean:chatgpt-markup -- [--dry-run | --apply]`,
      );
    }
  }

  // Checked before the database client loads, which would otherwise create
  // ./data/chat.db.
  if (!process.env.DATABASE_URL) {
    throw new Error("Set DATABASE_URL to the target SQLite database.");
  }

  const { eq } = await import("drizzle-orm");
  const { db } = await import("../lib/db/client");
  const { chats, messages } = await import("../lib/db/schema");
  const { convertChatGPTMarkup } = await import("../lib/import/chatgpt-markup");
  const { extractSearchText } = await import("../lib/search/extract");

  const computeUpdates = (tx: Pick<typeof db, "select">) => {
    const rows = tx
      .select({
        id: messages.id,
        chatId: messages.chatId,
        userId: chats.userId,
        parts: messages.parts,
      })
      .from(messages)
      .innerJoin(chats, eq(chats.id, messages.chatId))
      .where(eq(messages.role, "assistant"))
      .all();

    const updates: RewriteItem[] = [];
    let totalOpenUICardsAdded = 0;
    let skippedEmpty = 0;

    for (const row of rows) {
      if (!Array.isArray(row.parts) || row.parts.length === 0) continue;

      let changed = false;
      let openUICardsAdded = 0;
      const nextParts: AnyPart[] = [];

      for (const part of row.parts) {
        if (part && part.type === "text" && typeof part.text === "string") {
          const converted = convertChatGPTMarkup(part.text);
          const unchanged =
            converted.length === 1 &&
            converted[0].type === "text" &&
            converted[0].text === part.text;
          if (unchanged) {
            nextParts.push(part);
          } else {
            changed = true;
            if (converted.length === 1 && converted[0].type === "text") {
              nextParts.push({ ...part, text: converted[0].text });
            } else {
              for (const outPart of converted) {
                if (outPart.type === "tool-present_openui") openUICardsAdded++;
                nextParts.push(outPart as AnyPart);
              }
            }
          }
        } else {
          nextParts.push(part);
        }
      }

      if (changed) {
        if (nextParts.length === 0) {
          skippedEmpty++;
          continue;
        }
        totalOpenUICardsAdded += openUICardsAdded;
        updates.push({
          id: row.id,
          chatId: row.chatId,
          userId: row.userId,
          nextParts,
          openUICardsAdded,
        });
      }
    }

    return { scannedMessages: rows.length, updates, totalOpenUICardsAdded, skippedEmpty };
  };

  let scannedMessages = 0;
  let changedMessages = 0;
  let totalOpenUICardsAdded = 0;
  let skippedEmpty = 0;
  let ftsUpdated = 0;

  if (apply) {
    const sqlite = db.$client;
    const deleteFtsByRowid = sqlite.prepare("DELETE FROM messages_fts WHERE rowid = ?");
    const insertFts = sqlite.prepare(
      "INSERT INTO messages_fts (content, message_id, chat_id, user_id) VALUES (?, ?, ?, ?)",
    );

    db.transaction((tx) => {
      const plan = computeUpdates(tx);
      scannedMessages = plan.scannedMessages;
      changedMessages = plan.updates.length;
      totalOpenUICardsAdded = plan.totalOpenUICardsAdded;
      skippedEmpty = plan.skippedEmpty;
      if (plan.updates.length === 0) return;

      const targetIds = new Set(plan.updates.map((u) => u.id));
      // Resolve matching FTS5 rowids in a single pass instead of scanning the
      // unindexed `message_id` column once per updated row.
      const rowidsToDelete: number[] = [];
      for (const row of sqlite
        .prepare("SELECT rowid, message_id FROM messages_fts")
        .iterate() as Iterable<{ rowid: number; message_id: string }>) {
        if (targetIds.has(row.message_id)) {
          rowidsToDelete.push(row.rowid);
        }
      }
      for (const rowid of rowidsToDelete) {
        deleteFtsByRowid.run(rowid);
      }

      for (const item of plan.updates) {
        tx.update(messages)
          .set({ parts: item.nextParts })
          .where(eq(messages.id, item.id))
          .run();

        const content = extractSearchText(item.nextParts);
        if (content) {
          insertFts.run(content, item.id, item.chatId, item.userId);
          ftsUpdated++;
        }
      }
    });
  } else {
    const plan = computeUpdates(db);
    scannedMessages = plan.scannedMessages;
    changedMessages = plan.updates.length;
    totalOpenUICardsAdded = plan.totalOpenUICardsAdded;
    skippedEmpty = plan.skippedEmpty;
  }

  console.log(
    JSON.stringify({
      mode: apply ? "apply" : "dry-run",
      scannedMessages,
      changedMessages,
      openUICardsAdded: totalOpenUICardsAdded,
      skippedEmpty,
      ftsUpdated,
    }),
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
