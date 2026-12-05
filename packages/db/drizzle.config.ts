import { existsSync } from "node:fs";
import dotenv from "dotenv";
import { defineConfig } from "drizzle-kit";

// npm runs workspace scripts from packages/db, so the repo-root .env has to be
// loaded explicitly. Without this `npm run db:migrate` silently gets an empty URL.
for (const candidate of ["../../.env", ".env"]) {
  if (existsSync(candidate)) dotenv.config({ path: candidate });
}

// Same rule as makeDb's cleanDatabaseUrl: Neon's `channel_binding=require` is a libpq client
// option that postgres.js would send to the server as an unknown setting.
function cleanUrl(raw: string): string {
  try {
    const url = new URL(raw);
    for (const key of ["channel_binding", "connect_timeout", "pgbouncer"]) url.searchParams.delete(key);
    return url.toString();
  } catch {
    return raw;
  }
}

export default defineConfig({
  schema: "./src/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url: cleanUrl(process.env.DATABASE_URL ?? "") },
});
