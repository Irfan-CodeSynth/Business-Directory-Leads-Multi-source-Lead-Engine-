import "server-only";
import { wakeWorker } from "./workerSupervisor";

/**
 * Starts the hosted worker (`.github/workflows/worker.yml`) right away instead of
 * waiting for its 10-minute schedule. Optional: without a token the schedule alone
 * picks the job up. A failure here never fails the request that queued the job — the
 * job is already in the table and the next scheduled run will take it.
 */
export async function dispatchWorker(): Promise<void> {
  // The worker this server runs itself (if any) picks the job up now, not at its next poll.
  wakeWorker();
  const token = process.env.GITHUB_DISPATCH_TOKEN?.trim();
  const repo = process.env.GITHUB_REPO?.trim();
  if (!token || !repo) return;

  const ref = process.env.GITHUB_DISPATCH_REF?.trim() || "main";
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/worker.yml/dispatches`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error(`worker dispatch refused: HTTP ${res.status}`);
  } catch (err) {
    console.error(`worker dispatch failed: ${err instanceof Error ? err.message : err}`);
  }
}

/** The dashboard runs with a scheduled cloud worker rather than one on a laptop. */
export function hostedWorker(): boolean {
  return /^(1|true|yes|on)$/i.test(process.env.WORKER_HOSTED?.trim() ?? "") || !!process.env.GITHUB_DISPATCH_TOKEN?.trim();
}
