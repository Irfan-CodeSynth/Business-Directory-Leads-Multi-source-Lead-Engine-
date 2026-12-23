/**
 * Leads that share a phone number:
 *   npm run leads:dedupe              list them, change nothing
 *   npm run leads:dedupe -- --apply   merge each set into one lead, delete the rest
 *
 * `--hosted` is for GitHub Actions, where the disk is thrown away and a public
 * repository's logs are public: the copy of deleted leads goes to the `removed_leads`
 * table, and only counts are printed, never a name or a number.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { leads, type Lead } from "@dleads/db";
import { db } from "./db.js";
import { applyDedupe, backupToTable, planDedupe, type Backup } from "./dedupe.js";

const apply = process.argv.includes("--apply");
const hosted = process.argv.includes("--hosted");
const line = (lead: Lead) => `#${lead.id} ${lead.name} [${lead.source}, run ${lead.jobId}]`;

const backupToFile: Backup = (removed) => {
  const dir = fileURLToPath(new URL("../../../data/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  const file = `${dir}removed-leads-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify(removed, null, 2));
  console.log(`copy of the deleted leads: ${file}`);
};

try {
  const { groups } = apply ? await applyDedupe(db, hosted ? backupToTable : backupToFile) : await planDedupe(db);
  for (const group of hosted ? [] : groups) {
    console.log(`\n${group.phone}\n  keep    ${line(group.keep)}`);
    for (const lead of group.remove) console.log(`  ${apply ? "deleted" : "delete "} ${line(lead)}`);
    for (const lead of group.conflicts) console.log(`  left    ${line(lead)} (has its own status or notes)`);
  }
  const count = groups.reduce((sum, group) => sum + group.remove.length, 0);
  console.log(`\n${count} duplicate lead(s) ${apply ? "merged and deleted" : "would be deleted"}`);
  if (hosted) {
    const total = await db.$count(leads);
    const sizes = groups.map((group) => group.remove.length + group.conflicts.length + 1);
    const renamed = groups.flatMap((group) => group.remove.filter((lead) => lead.nameKey !== group.keep.nameKey));
    console.log(`numbers shared: ${groups.length}, largest set: ${Math.max(0, ...sizes)} leads`);
    console.log(`of the duplicates, ${renamed.length} have a different name from the lead kept`);
    console.log(`left alone because you worked on them: ${groups.reduce((sum, g) => sum + g.conflicts.length, 0)}`);
    console.log(`leads in the database now: ${total}`);
  }
  if (!apply && count) console.log("nothing was changed; add `-- --apply` to do it");
  process.exit(0);
} catch (err) {
  console.error(`failed, and nothing was changed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
