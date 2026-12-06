import { readFile } from "node:fs/promises";

// Imports a chat export for one user, for exports too large to upload in the
// browser. Run from apps/web with DATABASE_URL set to the target database:
//   npm run import:chats -- <user email> <export .zip or .json>
async function main() {
  const [email, file] = process.argv.slice(2);
  if (!email || !file) {
    throw new Error("Usage: npm run import:chats -- <user email> <export .zip or .json>");
  }
  // Checked before the database client loads, which would otherwise create
  // ./data/chat.db.
  if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL to the database to import into.");

  const { eq } = await import("drizzle-orm");
  const { db } = await import("../lib/db/client");
  const { user } = await import("../lib/db/schema");
  const { importChats } = await import("../lib/import");

  const [owner] = await db.select({ id: user.id }).from(user).where(eq(user.email, email)).limit(1);
  if (!owner) throw new Error(`No user with email ${email}.`);
  // shortcut: readFile stops at 2 GiB; stream the zip if an export ever exceeds that.
  const bytes = new Uint8Array(await readFile(file));
  console.log(JSON.stringify(await importChats(owner.id, bytes)));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
