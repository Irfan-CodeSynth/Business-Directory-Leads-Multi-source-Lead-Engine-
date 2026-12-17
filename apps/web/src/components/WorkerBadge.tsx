"use client";

import { useCallback, useEffect, useState } from "react";
import { Play, Square, Loader2 } from "lucide-react";
import type { WorkerStatus } from "@/lib/types";

function since(iso: string | null): string {
  if (!iso) return "never";
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

const REFRESH_MS = 5000;

const pill = "flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold";
const quiet = `${pill} border-line bg-surface2/60 text-muted`;
const warn = `${pill} border-warn-bg bg-warn-bg text-warn-fg`;

/**
 * The header's worker status, with Start / Stop for the worker this dashboard runs itself.
 * It re-reads /api/worker every few seconds, so it turns from "starting" to "live" (and
 * shows the job being worked on) without a page reload.
 */
export default function WorkerBadge({ worker: initial }: { worker: WorkerStatus }) {
  const [worker, setWorker] = useState(initial);
  const [log, setLog] = useState<string[]>([]);
  const [busy, setBusy] = useState<"start" | "stop" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/worker", { cache: "no-store" });
      if (!res.ok) return;
      const body = (await res.json()) as { status: WorkerStatus; log: string[] };
      setWorker(body.status);
      setLog(body.log);
    } catch {
      // Offline for a moment; the next tick tries again.
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const act = async (action: "start" | "stop") => {
    setBusy(action);
    setError(null);
    try {
      const res = await fetch("/api/worker", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = (await res.json()) as { status?: WorkerStatus; log?: string[]; error?: string };
      if (!res.ok) setError(body.error ?? `HTTP ${res.status}`);
      if (body.status) setWorker(body.status);
      if (body.log) setLog(body.log);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const recent = log.slice(-12).join("\n");
  const { embedded } = worker;

  if (embedded.enabled) {
    const button = embedded.wanted ? (
      <button
        type="button"
        onClick={() => act("stop")}
        disabled={busy !== null}
        className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface2/60 px-3 py-1 text-xs font-semibold text-muted transition hover:border-bad-fg hover:text-bad-fg disabled:opacity-60"
        title="Stop the worker. A job in progress is put back in the queue and resumes on Start."
      >
        {busy === "stop" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
        {busy === "stop" ? "Stopping…" : "Stop worker"}
      </button>
    ) : (
      <button
        type="button"
        onClick={() => act("start")}
        disabled={busy !== null}
        className="inline-flex items-center gap-1.5 rounded-full bg-accent-strong px-3 py-1 text-xs font-semibold text-white shadow-accent transition hover:bg-accent-dark disabled:opacity-60"
        title="Start the worker; queued runs begin straight away."
      >
        {busy === "start" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
        Start worker
      </button>
    );

    let badge: React.ReactNode;
    if (!embedded.wanted) {
      badge = (
        <span className={warn} title={recent || undefined}>
          <span className="h-2 w-2 rounded-full bg-warn-fg" />
          Worker stopped · queued runs wait until you start it
        </span>
      );
    } else if (!embedded.running) {
      badge = (
        <span className={warn} title={[embedded.lastError, recent].filter(Boolean).join("\n\n") || undefined}>
          <Loader2 className="h-3 w-3 animate-spin" />
          {embedded.lastError ? "Worker restarting…" : "Worker starting…"}
        </span>
      );
    } else if (!worker.online) {
      badge = (
        <span className={quiet} title={recent || undefined}>
          <Loader2 className="h-3 w-3 animate-spin" />
          Worker starting · connecting to the database
        </span>
      );
    } else {
      badge = (
        <span className={quiet} title={recent || (worker.version ? `Worker ${worker.version}` : undefined)}>
          <span className="h-2 w-2 rounded-full bg-ok-fg animate-pulse-dot" />
          Worker live{worker.currentJobId ? ` · running job #${worker.currentJobId}` : " · waiting for jobs"} ·{" "}
          {since(worker.lastSeenAt)}
        </span>
      );
    }

    return (
      <span className="flex items-center gap-2">
        {badge}
        {button}
        {error && <span className="text-xs font-semibold text-bad-fg">{error}</span>}
      </span>
    );
  }

  // This dashboard does not run a worker (WORKER_EMBEDDED=false): report the heartbeat of
  // whichever worker is out there — a laptop's `npm run worker`, or the scheduled cloud one.
  if (!worker.online && worker.hosted) {
    return (
      <span className={quiet} title={`Last run ${since(worker.lastSeenAt)}`}>
        <span className="h-2 w-2 rounded-full bg-muted" />
        Cloud worker idle · queued runs start within a few minutes
      </span>
    );
  }

  if (!worker.online) {
    return (
      <span className={warn} title={`Last heartbeat ${since(worker.lastSeenAt)}`}>
        <span className="h-2 w-2 rounded-full bg-warn-fg" />
        No worker running — start `npm run worker`
      </span>
    );
  }

  return (
    <span className={quiet} title={worker.version ? `Worker ${worker.version}` : undefined}>
      <span className="h-2 w-2 rounded-full bg-ok-fg animate-pulse-dot" />
      Worker online{worker.currentJobId ? ` · job #${worker.currentJobId}` : ""} · {since(worker.lastSeenAt)}
    </span>
  );
}
