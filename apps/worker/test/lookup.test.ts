import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { jobSourceStats, jobs, leadContacts, leads, type Db, type Job, type Lead } from "@dleads/db";
import type { ApifyConfig, ApifyItem } from "../src/adapters/apify.js";
import { processJob } from "../src/job.js";
import { matchScore } from "../src/lookup.js";
import { resultsPulledSince } from "../src/spend.js";
import { startTestDb, truncateAll, type TestDb } from "./pglite.js";

let db: Db;
let server: TestDb;

beforeAll(async () => {
  server = await startTestDb(5530);
  db = server.db;
});
afterAll(async () => {
  await server?.close();
});
beforeEach(async () => {
  await truncateAll(db);
});

const config: ApifyConfig = {
  token: "t",
  baseUrl: "https://api.apify.com/v2",
  yelpActor: "a/b",
  hotfrogActor: "c/d",
  country: "us",
  runTimeoutS: 300,
  pollIntervalMs: 1,
};

async function newJob(over: Partial<typeof jobs.$inferInsert> = {}): Promise<Job> {
  const [job] = await db
    .insert(jobs)
    .values({ keywords: ["restaurant"], locations: ["Dallas, TX"], sources: ["osm"], phase: "lookup", ...over })
    .returning();
  await db.insert(jobSourceStats).values({ jobId: job!.id, source: "osm", status: "done" });
  return job!;
}

async function newLead(jobId: number, id: string, over: Partial<typeof leads.$inferInsert> = {}): Promise<Lead> {
  const [lead] = await db
    .insert(leads)
    .values({
      jobId,
      name: "Cafe Amore",
      nameKey: "cafe amore",
      source: "osm",
      externalId: id,
      dedupKey: `n:osm:${id}`,
      dedupKind: "name",
      extra: { lat: 32.78, lon: -96.8 },
      ...over,
    })
    .returning();
  return lead!;
}

const place = (over: ApifyItem = {}): ApifyItem => ({
  title: "Cafe Amore",
  street: "1 Main St",
  city: "Dallas",
  postalCode: "75201",
  website: "https://cafeamore.com",
  phone: "(214) 555-0142",
  phoneUnformatted: "+12145550142",
  permanentlyClosed: false,
  location: { lat: 32.7801, lng: -96.8001 },
  ...over,
});

/** An Apify that finishes at once and hands back these rows. */
function apify(items: ApifyItem[], startStatus = 201) {
  const calls: { url: string; body: any }[] = [];
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (String(url).includes("/datasets/")) return new Response(JSON.stringify(items));
    if (startStatus >= 400) return new Response('{"error":{"message":"no credit"}}', { status: startStatus });
    return new Response(JSON.stringify({ data: { id: "r", defaultDatasetId: "d", status: "SUCCEEDED" } }), { status: startStatus });
  }) as typeof fetch;
  return { calls, fetch: fetchFn };
}

const run = (job: Job, api: ReturnType<typeof apify>, pages: Record<string, string> = {}) =>
  processJob(db, job, {
    log: () => {},
    adapter: () => {
      throw new Error("a lookup must not search a source");
    },
    fetchPage: async (url) => pages[url] ?? null,
    enrich: { delayMinMs: 0, delayMaxMs: 0 },
    lookup: { config, fetch: api.fetch, sleep: async () => {} },
  });

const leadRow = async (id: number) => (await db.select().from(leads).where(eq(leads.id, id)))[0]!;
const lookupStat = async (jobId: number) =>
  (await db.select().from(jobSourceStats).where(and(eq(jobSourceStats.jobId, jobId), eq(jobSourceStats.source, "gmaps"))))[0];

describe("paid contact lookup", () => {
  it("fills phone and website, then reads that website for the email", async () => {
    const job = await newJob();
    const blank = await newLead(job.id, "a");
    await newLead(job.id, "b", { name: "Has Phone", phone: "(214) 555-0100" });
    const api = apify([place()]);

    await run(job, api, { "https://cafeamore.com": "<p>hi@cafeamore.com</p>" });

    expect(api.calls[0]!.body).toMatchObject({ searchStringsArray: ["Cafe Amore"], maxCrawledPlacesPerSearch: 1 });
    expect(api.calls[0]!.url).toContain("maxTotalChargeUsd=0.50");
    expect(await leadRow(blank.id)).toMatchObject({ phone: "+12145550142", website: "https://cafeamore.com", enriched: true });
    const [contacts] = await db.select().from(leadContacts).where(eq(leadContacts.leadId, blank.id));
    expect(contacts?.emails).toEqual(["hi@cafeamore.com"]);
    expect(await lookupStat(job.id)).toMatchObject({ status: "done", merged: 1, resultsPulled: 1 });
    expect((await db.select().from(jobs))[0]!.status).toBe("done");
  });

  it("never pays for the same lead twice, even when nothing was found", async () => {
    const job = await newJob();
    await newLead(job.id, "a");
    await run(job, apify([place({ title: "Somewhere Else" })]));
    const again = apify([place()]);
    await run(job, again);
    expect(again.calls).toEqual([]);
  });

  it("reports a refusal, keeps the leads searchable and still finishes the job", async () => {
    const job = await newJob();
    const lead = await newLead(job.id, "a");
    await run(job, apify([], 402));
    expect(await lookupStat(job.id)).toMatchObject({ status: "blocked", resultsPulled: 0 });
    expect((await db.select().from(jobs))[0]!.status).toBe("done");
    expect((await leadRow(lead.id)).extra).not.toHaveProperty("contactLookupAt");
  });

  it("counts a lookup on last month's job toward this month's cap", async () => {
    const job = await newJob({ createdAt: new Date("2020-01-05") });
    await newLead(job.id, "a");
    await run(job, apify([place()]));
    expect(await resultsPulledSince(db, new Date("2020-02-01"))).toBe(1);
  });
});

describe("matchScore", () => {
  const lead = (over: Partial<Lead> = {}) =>
    ({ name: "Boston Market", address: null, postalCode: null, extra: { lat: 32.78, lon: -96.8 }, ...over }) as Lead;

  it("rejects another branch of the same chain", () => {
    expect(matchScore(lead(), place({ title: "Boston Market" }))).toBeGreaterThan(0);
    expect(matchScore(lead(), place({ title: "Boston Market", location: { lat: 32.9, lng: -96.8 } }))).toBe(0);
  });

  it("rejects a different business at the same place", () => {
    expect(matchScore(lead(), place({ title: "Pizza Hut" }))).toBe(0);
  });

  it("falls back to the address when the lead has no coordinates", () => {
    const listed = lead({ extra: {}, address: "1 Main St", postalCode: "75201" });
    expect(matchScore(listed, place({ title: "Boston Market" }))).toBeGreaterThan(0);
    expect(matchScore(lead({ extra: {} }), place({ title: "Boston Market" }))).toBe(0);
  });
});
