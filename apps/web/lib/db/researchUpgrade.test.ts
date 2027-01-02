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
/** A migrations folder holding the history only up to `lastIdx`, as a deployed server had it. */
function historyThrough(lastIdx: number) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "overtchat-research-history-"));
  const journal = JSON.parse(fs.readFileSync(path.join(migrationsFolder, "meta/_journal.json"), "utf8"));
  journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= lastIdx);
  fs.mkdirSync(path.join(folder, "meta"));
  fs.writeFileSync(path.join(folder, "meta/_journal.json"), JSON.stringify(journal));
  for (const entry of journal.entries) {
    fs.copyFileSync(path.join(migrationsFolder, `${entry.tag}.sql`), path.join(folder, `${entry.tag}.sql`));
  }
  return { folder, last: journal.entries.at(-1) };
}

describe("Deep Research server upgrade", () => {
  it("creates both research bindings and session pinning on a fresh database", () => {
    const sqlite = new Database(":memory:");
    try {
      registerSqliteFunctions(sqlite);
      migrate(drizzle(sqlite), { migrationsFolder });
      expect(columns(sqlite, "chat_generations")).toContain("research");
      expect(columns(sqlite, "agent_sessions")).toContain("pin_order");
      expect(columns(sqlite, "host_connector_pairings")).toEqual(expect.arrayContaining(["connector_id", "linked"]));
      expect(columns(sqlite, "host_connectors")).toContain("via_connector_id");
      expect(columns(sqlite, "chats")).toEqual(expect.arrayContaining(["mcp_server_ids", "last_reply_at", "last_seen_at"]));
      expect(columns(sqlite, "mcp_servers")).toContain("disabled_tools");
      expect(columns(sqlite, "model_configs")).toEqual(expect.arrayContaining(["router", "image_default", "image_model_id"]));
      expect(columns(sqlite, "projects")).toEqual(expect.arrayContaining(["icon", "color"]));
      expect(sqlite.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
    } finally {
      sqlite.close();
    }
  });
  it("applies 0.38's connector migrations to a server already on the research 0.37 history", () => {
    const { folder, last } = historyThrough(37);
    const sqlite = new Database(":memory:");
    try {
      expect(last).toMatchObject({ tag: "0037_upstream_session_pinning", when: 1796022457147 });
      registerSqliteFunctions(sqlite);
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: folder });
      expect(columns(sqlite, "host_connector_pairings")).not.toContain("connector_id");
      migrate(db, { migrationsFolder });
      expect(columns(sqlite, "host_connector_pairings")).toEqual(expect.arrayContaining(["connector_id", "linked"]));
      expect(columns(sqlite, "host_connectors")).toEqual(expect.arrayContaining(["via_connector_id", "via_ssh_alias"]));
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
      fs.rmSync(folder, { recursive: true });
    }
  });
  it("applies 0.39's MCP migrations to a server already on the research 0.38 history", () => {
    const { folder, last } = historyThrough(39);
    const sqlite = new Database(":memory:");
    try {
      expect(last).toMatchObject({ tag: "0039_connector_links", when: 1796022459147 });
      registerSqliteFunctions(sqlite);
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: folder });
      expect(columns(sqlite, "chats")).not.toContain("mcp_server_ids");
      expect(columns(sqlite, "mcp_servers")).not.toContain("disabled_tools");
      migrate(db, { migrationsFolder });
      expect(columns(sqlite, "chats")).toContain("mcp_server_ids");
      expect(columns(sqlite, "mcp_servers")).toContain("disabled_tools");
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
      fs.rmSync(folder, { recursive: true });
    }
  });
  it("applies 0.40's unread chat migration to a server already on the research 0.39 history", () => {
    const { folder, last } = historyThrough(41);
    const sqlite = new Database(":memory:");
    try {
      expect(last).toMatchObject({ tag: "0041_mcp_disabled_tools", when: 1796668662776 });
      registerSqliteFunctions(sqlite);
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: folder });
      expect(columns(sqlite, "chats")).not.toContain("last_reply_at");
      expect(columns(sqlite, "chats")).not.toContain("last_seen_at");
      migrate(db, { migrationsFolder });
      expect(columns(sqlite, "chats")).toEqual(expect.arrayContaining(["last_reply_at", "last_seen_at"]));
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
      fs.rmSync(folder, { recursive: true });
    }
  });
  it("applies 0.41's router and project appearance migrations to a server already on the research 0.40 history", () => {
    const { folder, last } = historyThrough(42);
    const sqlite = new Database(":memory:");
    try {
      expect(last).toMatchObject({ tag: "0042_chat_unread", when: 1796949501176 });
      registerSqliteFunctions(sqlite);
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: folder });
      expect(columns(sqlite, "model_configs")).not.toContain("router");
      expect(columns(sqlite, "projects")).not.toContain("icon");
      expect(columns(sqlite, "projects")).not.toContain("color");
      migrate(db, { migrationsFolder });
      expect(columns(sqlite, "model_configs")).toContain("router");
      expect(columns(sqlite, "projects")).toEqual(expect.arrayContaining(["icon", "color"]));
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
      fs.rmSync(folder, { recursive: true });
    }
  });
  it("applies 0.42's image model migrations to a server already on the research 0.41 history", () => {
    const { folder, last } = historyThrough(44);
    const sqlite = new Database(":memory:");
    try {
      expect(last).toMatchObject({ tag: "0044_project_appearance", when: 1798238019110 });
      registerSqliteFunctions(sqlite);
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: folder });
      expect(columns(sqlite, "model_configs")).not.toContain("image_default");
      expect(columns(sqlite, "model_configs")).not.toContain("image_model_id");
      migrate(db, { migrationsFolder });
      expect(columns(sqlite, "model_configs")).toEqual(expect.arrayContaining(["image_default", "image_model_id"]));
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
      fs.rmSync(folder, { recursive: true });
    }
  });

  it("upgrades the published research history once and preserves saved bindings and messages", () => {
    const { folder: previous, last } = historyThrough(36);
    const sqlite = new Database(":memory:");
    try {
      registerSqliteFunctions(sqlite);
      expect(last).toMatchObject({
        tag: "0036_mean_komodo", when: 1795949733077,
      });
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
      expect(columns(sqlite, "chats")).toEqual(expect.arrayContaining(["mcp_server_ids", "last_reply_at", "last_seen_at"]));
      expect(columns(sqlite, "mcp_servers")).toContain("disabled_tools");
      expect(columns(sqlite, "model_configs")).toEqual(expect.arrayContaining(["router", "image_default", "image_model_id"]));
      expect(columns(sqlite, "projects")).toEqual(expect.arrayContaining(["icon", "color"]));
      expect(sqlite.prepare("SELECT research FROM chat_generations WHERE id = 'generation'").get())
        .toEqual({ research: '{"jobId":"saved-job"}' });
      expect(sqlite.prepare("SELECT parts FROM messages WHERE id = 'report'").get())
        .toEqual({ parts: '[{"type":"text","text":"Saved report"}]' });
      const upgraded = sqlite.prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at").all();
      expect(upgraded.slice(0, history.length)).toEqual(history);
      expect(upgraded).toHaveLength(history.length + 10);
      expect(sqlite.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
      fs.rmSync(previous, { recursive: true });
    }
  });
});
