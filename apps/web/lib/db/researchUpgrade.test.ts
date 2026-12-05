import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerSqliteFunctions } from "./sqlite-functions";

const migrationsFolder = path.resolve("drizzle");

function columns(sqlite: Database.Database, table: string) {
  return sqlite.prepare("SELECT name FROM pragma_table_info(?)").pluck().all(table);
}

describe("Deep Research server upgrade", () => {
  it("creates both research bindings and session pinning on a fresh database", () => {
    const sqlite = new Database(":memory:");
    try {
      registerSqliteFunctions(sqlite);
      migrate(drizzle(sqlite), { migrationsFolder });
      expect(columns(sqlite, "chat_generations")).toContain("research");
      expect(columns(sqlite, "agent_sessions")).toContain("pin_order");
      expect(sqlite.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
    } finally {
      sqlite.close();
    }
  });

  it("upgrades the published research history once and preserves saved bindings and messages", () => {
    const previous = fs.mkdtempSync(path.join(os.tmpdir(), "overtchat-research-history-"));
    const sqlite = new Database(":memory:");
    try {
      registerSqliteFunctions(sqlite);
      const journal = JSON.parse(fs.readFileSync(path.join(migrationsFolder, "meta/_journal.json"), "utf8"));
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 36);
      expect(journal.entries.at(-1)).toMatchObject({
        tag: "0036_mean_komodo", when: 1795949733077,
      });
      fs.mkdirSync(path.join(previous, "meta"));
      fs.writeFileSync(path.join(previous, "meta/_journal.json"), JSON.stringify(journal));
      for (const entry of journal.entries) {
        fs.copyFileSync(path.join(migrationsFolder, `${entry.tag}.sql`), path.join(previous, `${entry.tag}.sql`));
      }
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: previous });
      const history = sqlite.prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at").all();
      expect(history.at(-1)).toEqual({
        hash: "1e090c7442a0003def6fb6016e90d6b2de2ca3968774ae6fa84ade2698ac3e32",
        created_at: 1795949733077,
      });
      expect(columns(sqlite, "agent_sessions")).not.toContain("pin_order");
      sqlite.exec(`
        INSERT INTO user (id, name, email) VALUES ('owner', 'Owner', 'owner@example.test');
        INSERT INTO chats (id, user_id, title) VALUES ('chat', 'owner', 'Saved research');
        INSERT INTO messages (id, chat_id, role, parts)
          VALUES ('report', 'chat', 'assistant', '[{"type":"text","text":"Saved report"}]');
        INSERT INTO chat_generations (id, chat_id, user_id, client_request_id, request_fingerprint, status, research)
          VALUES ('generation', 'chat', 'owner', 'request', 'fingerprint', 'complete', '{"jobId":"saved-job"}');
      `);

      migrate(db, { migrationsFolder });
      migrate(db, { migrationsFolder });

      expect(columns(sqlite, "agent_sessions")).toContain("pin_order");
      expect(sqlite.prepare("SELECT research FROM chat_generations WHERE id = 'generation'").get())
        .toEqual({ research: '{"jobId":"saved-job"}' });
      expect(sqlite.prepare("SELECT parts FROM messages WHERE id = 'report'").get())
        .toEqual({ parts: '[{"type":"text","text":"Saved report"}]' });
      const upgraded = sqlite.prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at").all();
      expect(upgraded.slice(0, history.length)).toEqual(history);
      expect(upgraded).toHaveLength(history.length + 1);
      expect(sqlite.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
      fs.rmSync(previous, { recursive: true });
    }
  });
});
