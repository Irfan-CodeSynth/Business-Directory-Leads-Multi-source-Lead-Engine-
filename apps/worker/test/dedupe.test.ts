import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { jobs, knownBusinesses, leadContacts, leads, leadSources, type Db, type Source } from "@dleads/db";
import { applyDedupe, backupToTable, planDedupe } from "../src/dedupe.js";
import { ingestLead, upsertContacts } from "../src/ingest.js";
import { startTestDb, truncateAll, type TestDb } from "./pglite.js";

let db: Db;
let server: TestDb;

beforeAll(async () => {
  server = await startTestDb(5560);
  db = server.db;
});
afterAll(async () => {
  await server?.close();
});
beforeEach(async () => {
  await truncateAll(db);
});

async function newJob(over: Partial<typeof jobs.$inferInsert> = {}): Promise<number> {
  const [job] = await db
    .insert(jobs)
    .values({ keywords: ["plumber"], locations: ["x"], sources: ["osm"], status: "done", ...over })
    .returning({ id: jobs.id });
  return job!.id;
}

/** Saved the way the old rule did: its own lead and ledger row, whatever number it has. */
async function oldLead(jobId: number, source: Source, id: string, over: Partial<typeof leads.$inferInsert> = {}) {
  await ingestLead(db, { jobId, source, raw: { externalId: id, name: `Name ${id} Co` } });
  const phone = { phone: "(512) 555-0142", phoneE164: "+15125550142" as string | null };
  const [row] = await db.update(leads).set({ ...phone, ...over }).where(eq(leads.externalId, id)).returning();
  await db
    .update(knownBusinesses)
    .set({ phone: row!.phone, phoneE164: row!.phoneE164 })
    .where(eq(knownBusinesses.leadId, row!.id));
  return row!;
}

const all = () => db.select().from(leads).orderBy(asc(leads.id));

describe("dedupe cleanup", () => {
  it("previews without changing anything", async () => {
    const job = await newJob();
    await oldLead(job, "yelp", "y1");
    await oldLead(job, "osm", "o1");
    const { groups } = await planDedupe(db);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ keep: { source: "osm" }, remove: [{ source: "yelp" }] });
    expect(await all()).toHaveLength(2);
  });

  it("merges into the best source, backs up the rest, and still recognises them later", async () => {
    const job = await newJob();
    const yelp = await oldLead(job, "yelp", "y1", { website: "https://acme.com" });
    const osm = await oldLead(job, "osm", "o1");
    const other = await oldLead(job, "osm", "o2", { phone: "(512) 555-0100", phoneE164: "+15125550100" });
    await upsertContacts(db, yelp.id, ["a@acme.com"], { facebook: "https://facebook.com/a" }, "profile");

    const saved: unknown[] = [];
    await applyDedupe(db, (removed) => void saved.push(...removed));

    expect((await all()).map((l) => l.id)).toEqual([osm.id, other.id]);
    expect((await all())[0]?.website).toBe("https://acme.com");
    const contacts = await db.select().from(leadContacts).where(eq(leadContacts.leadId, osm.id));
    expect(contacts[0]).toMatchObject({ emails: ["a@acme.com"], facebook: "https://facebook.com/a" });
    const links = await db.select().from(leadSources).where(eq(leadSources.leadId, osm.id));
    expect(links.map((l) => l.source).sort()).toEqual(["osm", "yelp"]);
    expect(saved).toMatchObject([{ keptLeadId: osm.id, lead: { id: yelp.id }, contacts: { emails: ["a@acme.com"] } }]);

    // Its number is gone from the listing, so only the ledger's memory of the id can match.
    const raw = { externalId: "y1", name: "Renamed" };
    expect(await ingestLead(db, { jobId: await newJob(), source: "yelp", raw })).toBe("merged");
    expect((await planDedupe(db)).groups).toEqual([]);
  });

  it("keeps the lead you worked on, and never deletes a second one", async () => {
    const job = await newJob();
    await oldLead(job, "osm", "o1");
    const called = await oldLead(job, "hotfrog", "h1", { status: "contacted" });
    const noted = await oldLead(job, "hotfrog", "h2", { notes: "call back in March" });

    const { groups } = await applyDedupe(db, () => {});
    expect(groups[0]?.conflicts.map((l) => l.id)).toEqual([noted.id]);
    expect(await all()).toMatchObject([
      { id: called.id, status: "contacted" },
      { id: noted.id, notes: "call back in March" },
    ]);
  });

  it("can keep the copy in the database", async () => {
    const job = await newJob();
    const osm = await oldLead(job, "osm", "o1");
    const yelp = await oldLead(job, "yelp", "y1");
    await applyDedupe(db, backupToTable);
    const kept = await db.execute(sql`select lead_id, kept_lead_id, data->'lead'->>'name' as name from removed_leads`);
    expect([...kept]).toEqual([{ lead_id: yelp.id, kept_lead_id: osm.id, name: yelp.name }]);
  });

  it("reads older local-format numbers in their run's country", async () => {
    const uk = await newJob({ searchSpec: { keyword: "p", category: "any", country: "GB", state: null, city: "London" } });
    const first = await oldLead(uk, "osm", "o1", { phone: "020 7183 8750", phoneE164: null });
    await oldLead(uk, "yelp", "y1", { phone: "+44 20 7183 8750", phoneE164: "+442071838750" });
    await applyDedupe(db, () => {});
    expect(await all()).toMatchObject([{ id: first.id, phoneE164: "+442071838750" }]);
  });

  it("changes nothing while a run is active or when the backup fails", async () => {
    const job = await newJob();
    await oldLead(job, "osm", "o1");
    await oldLead(job, "yelp", "y1");
    await expect(applyDedupe(db, () => { throw new Error("disk full"); })).rejects.toThrow("disk full");
    expect(await all()).toHaveLength(2);
    await newJob({ status: "running" });
    await expect(applyDedupe(db, () => {})).rejects.toThrow("queued or running");
    expect(await all()).toHaveLength(2);
  });
});
