/**
 * The paid contact lookup: leads that arrived with no phone and no website are searched
 * by name on Google Maps through an Apify Actor, one result per lead. It runs only when
 * the owner presses its button, shares the monthly result cap with the paid sources, and
 * never searches the same lead twice.
 *
 * A wrong number is worse than a blank one, so a result is used only when its name and
 * its place both agree with the lead's.
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  isSearchSpec,
  leads,
  LOOKUP_MARK,
  LOOKUP_SOURCE,
  locationLine,
  nameKey,
  needsLookup,
  zip5,
  type Db,
  type Job,
  type Lead,
} from "@dleads/db";
import { apifyConfig, DEFAULT_LOOKUP_ACTOR, runActor, type ApifyConfig, type ApifyItem } from "./adapters/apify.js";
import { BlockedError, makeBudget, sleep, type ResultSpend } from "./adapters/types.js";
import { fillPhone } from "./enrichment.js";

export interface LookupDeps {
  spend: ResultSpend;
  log(message: string): void;
  country?: string | null;
  /** Keeps the dashboard's "worker online" fresh while the Actor runs. */
  beat?: () => Promise<void>;
  config?: ApifyConfig;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface LookupResult {
  searched: number;
  filled: number;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** What a person would type to find this one business. */
export function lookupQuery(lead: Lead): string {
  return [lead.name, lead.address, lead.city, lead.region, lead.postalCode].filter(Boolean).join(", ");
}

function distanceKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180;
  const x = (bLon - aLon) * rad * Math.cos(((aLat + bLat) / 2) * rad);
  const y = (bLat - aLat) * rad;
  return Math.hypot(x, y) * 6371;
}

/**
 * How well a result fits a lead: 0 is "a different business". A shared name alone is not
 * enough, because a chain has a branch in every suburb, each with its own number.
 */
export function matchScore(lead: Lead, item: ApifyItem): number {
  const wanted = nameKey(lead.name);
  const got = nameKey(text(item.title) ?? "");
  if (!wanted || !got) return 0;
  const sameName = wanted.replace(/ /g, "") === got.replace(/ /g, "");
  const [short, long] = [wanted.split(" "), got.split(" ")].sort((a, b) => a.length - b.length) as [string[], string[]];
  const partOfName = short.every((word) => long.includes(word));
  if (!sameName && !partOfName) return 0;

  const location = item.location as { lat?: unknown; lng?: unknown } | null | undefined;
  const [lat, lon] = [number(lead.extra?.lat), number(lead.extra?.lon)];
  const [itemLat, itemLon] = [number(location?.lat), number(location?.lng)];
  if (lat != null && lon != null && itemLat != null && itemLon != null) {
    const km = distanceKm(lat, lon, itemLat, itemLon);
    return km <= (sameName ? 1 : 0.2) ? 2 - km : 0;
  }

  const houseNumber = (value: string | null) => value?.match(/^\s*(\d+)/)?.[1] ?? null;
  const street = houseNumber(lead.address);
  const sameStreet = street != null && street === houseNumber(text(item.street) ?? text(item.address));
  const zip = zip5(lead.postalCode);
  const sameZip = zip != null && zip === zip5(text(item.postalCode));
  if (sameStreet && (sameZip || sameName)) return 1;
  return sameName && sameZip ? 0.5 : 0;
}

export async function lookupContacts(db: Db, job: Job, deps: LookupDeps): Promise<LookupResult> {
  const cfg = deps.config ?? apifyConfig();
  if (!cfg.token.trim()) {
    throw new Error("APIFY_API_TOKEN is not set, so the contact lookup cannot run");
  }
  const candidates = await db.select().from(leads).where(needsLookup(job.id)).orderBy(asc(leads.id));
  const allowed = deps.spend.remaining();
  const batch = Number.isFinite(allowed) ? candidates.slice(0, allowed) : candidates;
  if (!batch.length) return { searched: 0, filled: 0 };

  const location = isSearchSpec(job.searchSpec)
    ? locationLine(job.searchSpec, "full")
    : job.locations.length === 1
      ? job.locations[0]
      : null;
  const queries = [...new Set(batch.map(lookupQuery))];
  const { results, statusMessage, timedOut } = await runActor({
    source: LOOKUP_SOURCE,
    cfg,
    actor: cfg.lookupActor ?? DEFAULT_LOOKUP_ACTOR,
    describe: `contact lookup for ${batch.length} lead(s)`,
    // Every filter and add-on is billed on top of the result, so none is asked for.
    input: {
      searchStringsArray: queries,
      maxCrawledPlacesPerSearch: 1,
      language: "en",
      ...(location ? { locationQuery: location } : {}),
    },
    // Twice the published price: room for a price change, not for a runaway run.
    maxChargeUsd: Math.max(0.5, queries.length * 0.01),
    spend: deps.spend,
    budget: makeBudget(Number(process.env.JOB_MAX_REQUESTS ?? 400)),
    log: deps.log,
    fetch: deps.fetch,
    sleep: async (ms) => {
      await deps.beat?.();
      await (deps.sleep ?? sleep)(ms);
    },
  });

  // Nothing at all plus a reason is the Actor being refused, not every lead being unknown.
  if (!results.length && statusMessage) throw new BlockedError(LOOKUP_SOURCE, `contact lookup: ${statusMessage}`);

  let filled = 0;
  const open = results.filter((item) => item.permanentlyClosed !== true);
  for (const lead of batch) {
    let best: ApifyItem | null = null;
    let score = 0;
    for (const item of open) {
      const next = matchScore(lead, item);
      if (next > score) [best, score] = [item, next];
    }
    if (best && (await applyResult(db, lead, best, deps.country))) filled++;
  }

  // Found or not, each one was paid for: a second press must only search new leads.
  // A run cut short never reached some of them, and those stay eligible.
  const reached = new Set(results.map((item) => text(item.searchString)));
  const searched = timedOut ? batch.filter((lead) => reached.has(lookupQuery(lead))) : batch;
  if (searched.length) await db
    .update(leads)
    .set({ extra: sql`coalesce(${leads.extra}, '{}'::jsonb) || jsonb_build_object(${LOOKUP_MARK}::text, ${new Date().toISOString()}::text)` })
    .where(inArray(leads.id, searched.map((lead) => lead.id)));
  return { searched: searched.length, filled };
}

async function applyResult(db: Db, lead: Lead, item: ApifyItem, country?: string | null): Promise<boolean> {
  const phone = text(item.phoneUnformatted) ?? text(item.phone);
  const website = text(item.website);
  if (phone) await fillPhone(db, lead.id, phone, country);
  if (website) {
    // The website pass that follows reads it for emails and social links.
    await db
      .update(leads)
      .set({ website, enriched: false })
      .where(and(eq(leads.id, lead.id), isNull(leads.website)));
  }
  await db
    .update(leads)
    .set({
      address: sql`coalesce(${leads.address}, ${text(item.street)})`,
      city: sql`coalesce(${leads.city}, ${text(item.city)})`,
      postalCode: sql`coalesce(${leads.postalCode}, ${text(item.postalCode)})`,
    })
    .where(eq(leads.id, lead.id));
  const [after] = await db.select({ phone: leads.phone, website: leads.website }).from(leads).where(eq(leads.id, lead.id));
  return Boolean(after?.phone || after?.website);
}
