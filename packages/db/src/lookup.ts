import { and, eq, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { billedSources, jobs, jobSourceStats, leads, LOOKUP_SOURCE } from "./schema.js";

/** Key in `leads.extra` that says this lead was already paid for once. */
export const LOOKUP_MARK = "contactLookupAt";

/**
 * The leads a paid lookup is for: nobody to call, no site to read, and not looked up
 * before. The dashboard counts and the worker selects with the same rule, so the price
 * on the button is for the leads the worker will search.
 */
export function needsLookup(jobId: number): SQL {
  return and(
    eq(leads.jobId, jobId),
    isNull(leads.phone),
    isNull(leads.website),
    sql`coalesce(${leads.extra} ->> ${LOOKUP_MARK}, '') = ''`,
  )!;
}

/**
 * Results billed since `since`. A lookup can run on a job from an earlier month, so its
 * rows count by when the lookup ran rather than by when the job was created.
 */
export function billedSince(since: Date): SQL {
  return and(
    inArray(jobSourceStats.source, [...billedSources]),
    or(
      gte(jobs.createdAt, since),
      and(eq(jobSourceStats.source, LOOKUP_SOURCE), gte(jobSourceStats.startedAt, since)),
    ),
  )!;
}
