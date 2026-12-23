/**
 * Leads that share a phone number:
 *   npm run leads:dedupe              list them, change nothing
 *   npm run leads:dedupe -- --apply   merge each set into one lead, delete the rest
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Lead } from "@dleads/db";
import { db } from "./db.js";
import { applyDedupe, planDedupe } from "./dedupe.js";

const apply = process.argv.includes("--apply");
const line = (lead: Lead) => `#${lead.id} ${lead.name} [${lead.source}, run ${lead.jobId}]`;

function backup(removed: unknown[]): void {
  const dir = fileURLToPath(new URL("../../../data/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  const file = `${dir}removed-leads-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify(removed, null, 2));
  console.log(`copy of the deleted leads: ${file}`);
}

try {
  const { groups } = apply ? await applyDedupe(db, backup) : await planDedupe(db);
  for (const group of groups) {
    console.log(`\n${group.phone}\n  keep    ${line(group.keep)}`);
    for (const lead of group.remove) console.log(`  ${apply ? "deleted" : "delete "} ${line(lead)}`);
    for (const lead of group.conflicts) console.log(`  left    ${line(lead)} (has its own status or notes)`);
  }
  const count = groups.reduce((sum, group) => sum + group.remove.length, 0);
  console.log(`\n${count} duplicate lead(s) ${apply ? "merged and deleted" : "would be deleted"}`);
  if (!apply && count) console.log("nothing was changed; add `-- --apply` to do it");
  process.exit(0);
} catch (err) {
  console.error(`nothing was changed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
