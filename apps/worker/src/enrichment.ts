/**
 * The enrichment pass: take the websites the collect phase found, read each domain
 * once, and write what it publishes onto every lead that shares it.
 *
 * The domain — not the listing — owns the details, so a chain of five stores costs one
 * crawl, and `website_observations` makes that crawl cost nothing for the next job.
 */
import { and, eq, gte, inArray, ne, sql } from "drizzle-orm";
import {
  completePhone,
  jobSourceStats,
  knownBusinesses,
  leadContacts,
  leads,
  phonesE164,
  websiteObservations,
  type Db,
  type EmailSource,
  type Lead,
  type Source,
  type WebsiteObservation,
} from "@dleads/db";
import {
  crawlSite,
  detailsFromPages,
  enrichConfig,
  hostOf,
  isJunkEmail,
  makeFetchPage,
  type EnrichConfig,
  type PageFetcher,
  type SiteDetails,
} from "./enrich.js";
import { upsertContacts } from "./ingest.js";
import { classifySocial, normalizeSocialUrl, socialNetworks, type SocialNetwork } from "./socials.js";

/**
 * A directory's page *about* the business is not the business's website: crawling it
 * would visit a site whose terms forbid it instead of the lead's own pages.
 */
const NOT_A_BUSINESS_SITE = ["yelp.com", "yellowpages.com", "hotfrog.com", "google.com", "maps.google.com"];

/**
 * Observations older than this were read by an extractor that missed footers, contact
 * links, restaurant markup and `tel:` numbers, so they are read again instead of reused.
 * Move it forward whenever the extractor learns something worth a second visit.
 */
const EXTRACTOR_REVISED_AT = Date.parse("2026-12-24T19:00:00Z");
/** A site that answered nothing may only have been down, so it is retried much sooner. */
const EMPTY_CACHE_DAYS = 7;

export interface EnrichDeps {
  fetchPage?: PageFetcher;
  config?: Partial<EnrichConfig>;
  log?: (message: string) => void;
  /** The run's country, which a site's local phone format is read in. */
  country?: string | null;
  /** Called after each host is finished; throws to stop the pass at a checkpoint. */
  checkpoint?: () => Promise<void>;
  progress?: (done: number, total: number) => Promise<void>;
}

export interface EnrichStats {
  hostsCrawled: number;
  hostsReused: number;
  leadsEnriched: number;
}

export async function enrichLeads(db: Db, jobId: number, deps: EnrichDeps = {}): Promise<EnrichStats> {
  const config = enrichConfig(deps.config);
  const fetchPage = deps.fetchPage ?? makeFetchPage(config);
  const log = deps.log ?? ((message: string) => console.log(`[enrich ${jobId}] ${message}`));

  const rows = await db.select().from(leads).where(and(eq(leads.jobId, jobId), eq(leads.enriched, false)));
  const byHost = groupByHost(rows);
  const total = byHost.size;

  const stats: EnrichStats = { hostsCrawled: 0, hostsReused: 0, leadsEnriched: 0 };
  const perSource = new Map<Source, number>();
  let done = 0;

  // A listing whose "website" is its Facebook or Instagram page has told us that profile.
  if (config.maxHosts > 0) {
    for (const lead of rows) {
      const network = lead.website ? classifySocial(lead.website) : null;
      if (network) await upsertContacts(db, lead.id, [], { [network]: normalizeSocialUrl(lead.website!) }, "profile");
    }
  }

  // Sites are read a few at a time, each one still page by page at its own pace; only the
  // waiting overlaps. Everything written to the database stays in order.
  const hosts = [...byHost];
  while (hosts.length) {
    const room = config.maxHosts - stats.hostsCrawled;
    if (room <= 0) {
      log(`enrichment stopped at ${config.maxHosts} domains; ${hosts.length} not visited this run`);
      break;
    }
    const batch: { host: string; group: Lead[]; cached: WebsiteObservation | null }[] = [];
    for (const [host, group] of hosts.splice(0, Math.min(config.concurrency, room))) {
      batch.push({ host, group, cached: await freshObservation(db, host, config.cacheDays) });
    }
    const crawled = await Promise.all(
      batch.map(({ group, cached }) => (cached ? null : crawlSite(group[0]!.website!, fetchPage, config))),
    );

    for (const [i, { host, group, cached }] of batch.entries()) {
      let details: SiteDetails;
      if (cached) {
        stats.hostsReused++;
        details = detailsFromObservation(cached);
      } else {
        const pages = crawled[i] ?? [];
        details = detailsFromPages(pages, deps.country);
        await recordObservation(db, host, details, pages.length);
        stats.hostsCrawled++;
      }

      for (const lead of group) {
        await applyDetails(db, lead, details, deps.country);
        stats.leadsEnriched++;
        perSource.set(lead.source, (perSource.get(lead.source) ?? 0) + 1);
      }

      done++;
      await deps.progress?.(done, total);
      if (deps.checkpoint) await deps.checkpoint();
    }
  }

  for (const [source, count] of perSource) await addEnriched(db, jobId, source, count);
  if (total) log(`${stats.leadsEnriched} leads from ${total} domains (${stats.hostsCrawled} crawled, ${stats.hostsReused} reused)`);
  return stats;
}

/** Leads that have a website worth crawling, in the order they were collected. */
function groupByHost(rows: Lead[]): Map<string, Lead[]> {
  const byHost = new Map<string, Lead[]>();
  for (const lead of rows) {
    const website = lead.website;
    if (!website || !isBusinessSite(website)) continue;
    const host = hostOf(website);
    if (!host) continue;
    const group = byHost.get(host);
    if (group) group.push(lead);
    else byHost.set(host, [lead]);
  }
  return byHost;
}

function isBusinessSite(website: string): boolean {
  if (classifySocial(website)) return false;
  const host = hostOf(website);
  if (!host) return false;
  return !NOT_A_BUSINESS_SITE.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
}

async function freshObservation(db: Db, host: string, cacheDays: number): Promise<WebsiteObservation | null> {
  const notBefore = new Date(Math.max(Date.now() - cacheDays * 86_400_000, EXTRACTOR_REVISED_AT));
  const [row] = await db
    .select()
    .from(websiteObservations)
    .where(and(eq(websiteObservations.host, host), gte(websiteObservations.checkedAt, notBefore)));
  if (!row) return null;
  const retryEmptyBefore = Date.now() - EMPTY_CACHE_DAYS * 86_400_000;
  return row.pagesFetched > 0 || row.checkedAt.getTime() >= retryEmptyBefore ? row : null;
}

function detailsFromObservation(row: WebsiteObservation): SiteDetails {
  const socials: Partial<Record<SocialNetwork, string>> = {};
  for (const network of socialNetworks) {
    const value = row.socials?.[network];
    if (typeof value === "string") socials[network] = value;
  }
  return { emails: row.emails ?? [], socials, phone: row.phone };
}

/** Even a site that answered nothing is recorded: the next job must not pay for it twice. */
async function recordObservation(db: Db, host: string, details: SiteDetails, pagesFetched: number): Promise<void> {
  const values = {
    host,
    emails: details.emails.length ? details.emails : null,
    socials: Object.keys(details.socials).length ? details.socials : null,
    phone: details.phone,
    pagesFetched,
    checkedAt: new Date(),
  };
  await db
    .insert(websiteObservations)
    .values(values)
    .onConflictDoUpdate({
      target: websiteObservations.host,
      // `excluded` is the row we just tried to insert, so a re-crawl overwrites the
      // stale observation with the fresh one instead of keeping the old details.
      set: {
        emails: sql`excluded.emails`,
        socials: sql`excluded.socials`,
        phone: sql`excluded.phone`,
        pagesFetched: sql`excluded.pages_fetched`,
        checkedAt: sql`excluded.checked_at`,
      },
    });
}

async function applyDetails(db: Db, lead: Lead, details: SiteDetails, country?: string | null): Promise<void> {
  const fromProfile = lead.emailsFromProfile ?? [];
  const emails = [...new Set([...fromProfile, ...details.emails])];
  const source: EmailSource =
    fromProfile.length && details.emails.length ? "both" : fromProfile.length ? "profile" : "website";

  if (emails.length || Object.keys(details.socials).length) {
    await upsertContacts(db, lead.id, emails, details.socials, source);
  }
  if (!details.emails.length) await dropJunkEmails(db, lead.id);
  // The listing's own number stays authoritative; the site's fills only a gap, or replaces
  // a directory's number that has digits missing.
  const usable = lead.source === "csv" ? lead.phone : completePhone(lead.phone, country);
  if (!usable && details.phone) await fillPhone(db, lead.id, details.phone, country);
  await db.update(leads).set({ enriched: true }).where(eq(leads.id, lead.id));
}

/** An earlier crawl may have stored a tracker key as the lead's email; nothing replaces it here. */
async function dropJunkEmails(db: Db, leadId: number): Promise<void> {
  const [row] = await db.select().from(leadContacts).where(eq(leadContacts.leadId, leadId));
  if (row?.emailSource !== "website" || !row.emails?.length) return;
  const kept = row.emails.filter((email) => !isJunkEmail(email));
  if (kept.length === row.emails.length) return;
  await db
    .update(leadContacts)
    .set({ emails: kept.length ? kept : null, emailSource: kept.length ? "website" : null })
    .where(eq(leadContacts.leadId, leadId));
}

/** One number stays on one lead: a number another lead already has is not copied here. */
export async function fillPhone(db: Db, leadId: number, phone: string, country?: string | null): Promise<void> {
  const numbers = phonesE164(phone, country);
  // A number with digits missing is worse than none.
  if (!numbers.length) return;
  const [owner] = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(inArray(leads.phoneE164, numbers), ne(leads.id, leadId)))
    .limit(1);
  if (owner) return;
  const set = { phone: completePhone(phone, country), phoneE164: numbers[0]! };
  await db.update(leads).set(set).where(eq(leads.id, leadId));
  // The ledger learns it too, or the next source to list this number would not match.
  await db
    .update(knownBusinesses)
    .set(set)
    .where(and(eq(knownBusinesses.leadId, leadId), sql`${knownBusinesses.phoneE164} is null`));
}

async function addEnriched(db: Db, jobId: number, source: Source, count: number): Promise<void> {
  await db
    .insert(jobSourceStats)
    .values({ jobId, source, enriched: count })
    .onConflictDoUpdate({
      target: [jobSourceStats.jobId, jobSourceStats.source],
      set: { enriched: sql`${jobSourceStats.enriched} + ${count}` },
    });
}
