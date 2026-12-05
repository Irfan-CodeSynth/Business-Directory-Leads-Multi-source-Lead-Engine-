import { describe, expect, it } from "vitest";
import { cleanDatabaseUrl } from "../src/index.js";

describe("cleanDatabaseUrl", () => {
  it("drops libpq-only options that the server would reject as settings", () => {
    const url = cleanDatabaseUrl(
      "postgresql://u:p@ep-x-pooler.c-15.us-east-1.aws.neon.tech/neondb?channel_binding=require&sslmode=require",
    );
    expect(url).toBe("postgresql://u:p@ep-x-pooler.c-15.us-east-1.aws.neon.tech/neondb?sslmode=require");
  });

  it("leaves a plain URL alone", () => {
    expect(cleanDatabaseUrl("postgres://127.0.0.1:5434/pglite")).toBe("postgres://127.0.0.1:5434/pglite");
  });
});
