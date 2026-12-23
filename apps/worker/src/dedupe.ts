import { asc, eq, inArray, sql } from "drizzle-orm";
import {
  bySourcePriority,
  jobs,
  knownBusinesses,
  leadContacts,
  leads,
  leadSources,
  phonesE164,
  type Db,
  type Lead,
  type LeadContact,
  type LeadSourceRow,
} from "@dleads/db";
import { fillBlanks, identityOf, upsertContacts, type Store } from "./ingest.js";
import { countryOf } from "./job.js";
import { socialNetworks } from "./socials.js";
import type { RawLead } from "./adapters/types.js";

/**
 * Cleanup for leads saved before one phone number meant one lead. Planning only reads;
 * applying merges each duplicate into the lead that is kept, then deletes it.
 */
export interface DuplicateGroup {
  phone: string;
  keep: Lead;
  remove: Lead[];
  /** Same number, but the owner has worked on it too, so it is never deleted. */
  conflicts: Lead[];
}

export interface DedupePlan {
  groups: DuplicateGroup[];
  /** Leads whose stored comparison number is missing or was read in the wrong country. */
  renumber: { leadId: number; phoneE164: string }[];
}

const isWorked = (lead: Lead) => lead.status !== "new" || Boolean(lead.notes?.trim());

export async function planDedupe(db: Store): Promise<DedupePlan> {
  const rows = await db
    .select({ lead: leads, searchSpec: jobs.searchSpec })
    .from(leads)
    .innerJoin(jobs, eq(jobs.id, leads.jobId))
    .orderBy(asc(leads.id));
  // Worked-on leads first, then the better source, then the oldest: whoever claims a
  // number first keeps it.
  rows.sort(
    (a, b) =>
      Number(isWorked(b.lead)) - Number(isWorked(a.lead)) ||
      bySourcePriority(a.lead.source, b.lead.source) ||
      a.lead.id - b.lead.id,
  );

  const owners = new Map<string, DuplicateGroup>();
  const renumber: DedupePlan["renumber"] = [];
  for (const { lead, searchSpec } of rows) {
    const phones = phonesE164(lead.phone, countryOf({ searchSpec }));
    if (!phones.length) continue;
    const shared = phones.find((phone) => owners.has(phone));
    const group = shared ? owners.get(shared)! : null;
    if (group && !isWorked(lead)) {
      group.remove.push(lead);
      continue;
    }
    if (group) group.conflicts.push(lead);
    // It still owns whatever number nobody claimed, so later leads can join it there.
    const free = phones.filter((phone) => !owners.has(phone));
    if (free.length) {
      const own: DuplicateGroup = { phone: free[0]!, keep: lead, remove: [], conflicts: [] };
      for (const phone of free) owners.set(phone, own);
    }
    if (lead.phoneE164 !== phones[0]) renumber.push({ leadId: lead.id, phoneE164: phones[0]! });
  }
  const groups = [...new Set(owners.values())].filter((g) => g.remove.length || g.conflicts.length);
  return { groups, renumber };
}

/** One deleted lead with everything that hung off it, enough to put it back by hand. */
export interface RemovedLead {
  keptLeadId: number;
  lead: Lead;
  contacts: LeadContact | null;
  sources: LeadSourceRow[];
}

export type Backup = (removed: RemovedLead[], tx: Store) => void | Promise<void>;

/**
 * Keeps the copy in the database itself, for a run on a hosted machine whose disk is
 * thrown away. Same transaction as the delete, so there is never one without the other.
 */
export const backupToTable: Backup = async (removed, tx) => {
  await tx.execute(sql`create table if not exists removed_leads (
    lead_id integer not null, kept_lead_id integer not null, data jsonb not null,
    removed_at timestamptz not null default now()
  )`);
  for (const row of removed) {
    await tx.execute(
      sql`insert into removed_leads (lead_id, kept_lead_id, data) values (${row.lead.id}, ${row.keptLeadId}, ${JSON.stringify(row)}::jsonb)`,
    );
  }
};

/**
 * Plans again inside the transaction, so what is deleted is what the database holds
 * now. `backup` sees every lead before it goes, and throwing there cancels everything.
 */
export async function applyDedupe(db: Db, backup: Backup): Promise<DedupePlan> {
  return db.transaction(async (tx) => {
    const active = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(inArray(jobs.status, ["pending", "running"]));
    if (active.length) throw new Error(`run ${active.map((job) => job.id).join(", ")} is queued or running; try again when it has finished`);

    const plan = await planDedupe(tx);
    const ids = plan.groups.flatMap((group) => group.remove.map((lead) => lead.id));
    if (ids.length) {
      const contacts = await tx.select().from(leadContacts).where(inArray(leadContacts.leadId, ids));
      const links = await tx.select().from(leadSources).where(inArray(leadSources.leadId, ids));
      await backup(
        plan.groups.flatMap((group) =>
          group.remove.map((lead) => ({
            keptLeadId: group.keep.id,
            lead,
            contacts: contacts.find((row) => row.leadId === lead.id) ?? null,
            sources: links.filter((row) => row.leadId === lead.id),
          })),
        ),
        tx,
      );
    }

    for (const { leadId, phoneE164 } of plan.renumber) {
      await tx.update(leads).set({ phoneE164 }).where(eq(leads.id, leadId));
      await tx.update(knownBusinesses).set({ phoneE164 }).where(eq(knownBusinesses.leadId, leadId));
    }
    for (const group of plan.groups) {
      for (const lead of group.remove) await mergeInto(tx, group.keep, lead);
    }
    return plan;
  });
}

async function mergeInto(tx: Store, keep: Lead, lead: Lead): Promise<void> {
  const raw: RawLead = { ...lead, emails: lead.emailsFromProfile ?? undefined, extra: undefined };
  await fillBlanks(tx, keep.id, raw, identityOf(raw, lead.source));

  const [contacts] = await tx.select().from(leadContacts).where(eq(leadContacts.leadId, lead.id));
  if (contacts) {
    const socials: Record<string, string> = {};
    for (const network of socialNetworks) {
      const url = contacts[network];
      if (url) socials[network] = url;
    }
    await upsertContacts(tx, keep.id, contacts.emails ?? [], socials, contacts.emailSource ?? "profile");
  }

  const links = await tx.select().from(leadSources).where(eq(leadSources.leadId, lead.id));
  if (links.length) {
    await tx
      .insert(leadSources)
      .values(links.map((link) => ({ ...link, leadId: keep.id })))
      .onConflictDoNothing();
  }
  // The ledger keeps every listing id it knew, now pointing at the lead that stays, so
  // the next run recognises the deleted listing instead of collecting it again.
  await tx
    .update(knownBusinesses)
    .set({ leadId: keep.id, jobId: keep.jobId, phoneE164: sql`coalesce(${leads.phoneE164}, ${knownBusinesses.phoneE164})` })
    .from(leads)
    .where(sql`${knownBusinesses.leadId} = ${lead.id} and ${leads.id} = ${keep.id}`);
  await tx.delete(leads).where(eq(leads.id, lead.id));
}
