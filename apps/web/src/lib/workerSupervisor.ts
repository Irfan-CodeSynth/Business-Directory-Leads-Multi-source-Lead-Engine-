import "server-only";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { and, eq } from "drizzle-orm";
import { jobs, workerStatus } from "@dleads/db";
import { getDb } from "./db";

/**
 * Runs the queue worker as a child of the dashboard's own server, so `npm run web` (or the
 * hosted dashboard) is the only thing that has to be started: no second terminal with
 * `npm run worker`. The worker is still the same program — `apps/worker/src/index.ts`,
 * started with `node --import tsx` — so a crash in a scraper cannot take the dashboard down,
 * and a crash of the worker is followed by a restart.
 *
 * Start / Stop in the header drive this. Stop lets the worker finish between jobs; if a job
 * is mid-run the worker is ended after a short grace and the job is put back in the queue,
 * so the next Start resumes it ("already collected" listings are not written twice).
 *
 * State lives on `globalThis`: Next compiles route handlers and the instrumentation hook
 * into separate bundles, and a module-level variable would give each its own supervisor.
 */

export interface EmbeddedWorkerState {
  /** WORKER_EMBEDDED is not switched off, so this server can run the worker. */
  enabled: boolean;
  /** The user (or autostart) wants it running; a crash is followed by a restart. */
  wanted: boolean;
  /** A worker process is alive right now. */
  running: boolean;
  pid: number | null;
  startedAt: string | null;
  restarts: number;
  /** Why the last process ended, when it was not asked to. */
  lastError: string | null;
  /** The last lines the worker printed, newest last. */
  log: string[];
}

interface Supervisor {
  child: ChildProcess | null;
  wanted: boolean;
  startedAt: Date | null;
  restarts: number;
  lastError: string | null;
  log: string[];
  restartTimer: NodeJS.Timeout | null;
  backoffMs: number;
  stopping: Promise<void> | null;
}

const LOG_LINES = 80;
const STOP_GRACE_MS = Number(process.env.WORKER_STOP_GRACE_MS ?? 8000);
const KEY = Symbol.for("dleads.workerSupervisor");

function sup(): Supervisor {
  const g = globalThis as unknown as Record<symbol, Supervisor | undefined>;
  return (g[KEY] ??= {
    child: null,
    wanted: false,
    startedAt: null,
    restarts: 0,
    lastError: null,
    log: [],
    restartTimer: null,
    backoffMs: 2000,
    stopping: null,
  });
}

const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test(v?.trim() ?? "");
const falsy = (v: string | undefined) => /^(0|false|no|off)$/i.test(v?.trim() ?? "");

/**
 * Serverless hosts (Vercel, Netlify, AWS Lambda) freeze or end a function seconds after it
 * answers, so a child process there would be killed mid-run in every function instance. On
 * those the dashboard never runs the worker; the GitHub Actions worker is the hosted one.
 */
export function serverlessHost(): boolean {
  return !!(process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
}

/** On unless WORKER_EMBEDDED=false, or the dashboard runs on a serverless host. */
export function embeddedEnabled(): boolean {
  return !serverlessHost() && !falsy(process.env.WORKER_EMBEDDED);
}

/** Start the worker together with the server unless WORKER_AUTOSTART=false. */
export function autostartEnabled(): boolean {
  return embeddedEnabled() && !falsy(process.env.WORKER_AUTOSTART);
}

/**
 * The worker's entry file. `npm run web` runs from apps/web and the standalone build from
 * apps/web/.next/standalone/..., so walk up from the working directory to the repo root.
 */
export function findWorkerEntry(startDir = process.cwd()): string | null {
  const override = process.env.WORKER_ENTRY?.trim();
  if (override) return existsSync(override) ? resolve(override) : null;
  let dir = resolve(startDir);
  for (let depth = 0; depth < 8; depth++) {
    const candidate = join(dir, "apps", "worker", "src", "index.ts");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function remember(line: string): void {
  const s = sup();
  for (const part of line.split(/\r?\n/)) {
    if (!part.trim()) continue;
    s.log.push(part.length > 400 ? `${part.slice(0, 400)}…` : part);
  }
  if (s.log.length > LOG_LINES) s.log.splice(0, s.log.length - LOG_LINES);
}

function pipe(stream: NodeJS.ReadableStream | null, out: (line: string) => void): void {
  if (!stream) return;
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      remember(line);
      out(`[worker] ${line}`);
    }
  });
}

function spawnWorker(): void {
  const s = sup();
  if (s.child) return;
  const entry = findWorkerEntry();
  if (!entry) {
    s.lastError = "Could not find apps/worker/src/index.ts next to the dashboard; set WORKER_ENTRY.";
    remember(s.lastError);
    console.error(`[worker] ${s.lastError}`);
    return;
  }

  const workerDir = dirname(dirname(entry));
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: workerDir,
    // The dashboard's environment (DATABASE_URL, OSM_USER_AGENT, APIFY_API_TOKEN…) is the
    // worker's too; the worker also reads the repo root's .env for anything missing here.
    env: { ...process.env, WORKER_ONCE: "", NODE_OPTIONS: "" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  s.child = child;
  s.startedAt = new Date();
  remember(`started worker (pid ${child.pid})`);
  console.log(`[worker] started (pid ${child.pid})`);
  pipe(child.stdout, (l) => console.log(l));
  pipe(child.stderr, (l) => console.error(l));

  // A worker that ran for a while before dying earns a quick restart; one that dies at boot
  // (no database yet, bad env) backs off up to a minute so the log is readable.
  const spawnedAt = Date.now();
  child.on("error", (err) => {
    s.lastError = `could not start the worker: ${err.message}`;
    remember(s.lastError);
  });
  child.on("exit", async (code, signal) => {
    const how = signal ? `signal ${signal}` : `code ${code}`;
    remember(`worker exited (${how})`);
    // Anything but a clean exit may have left the job it was on `running`; put it back in
    // line before a new worker boots, or that worker would take it for another one's.
    if (code !== 0) {
      await requeueInterruptedJob().catch((err) =>
        remember(`could not requeue the interrupted job: ${err instanceof Error ? err.message : err}`),
      );
    }
    if (s.child === child) s.child = null;
    if (!s.wanted) return;
    s.lastError = `worker exited unexpectedly (${how})`;
    if (Date.now() - spawnedAt > 60_000) s.backoffMs = 2000;
    const delay = s.backoffMs;
    s.backoffMs = Math.min(s.backoffMs * 2, 60_000);
    remember(`restarting in ${Math.round(delay / 1000)}s`);
    s.restartTimer = setTimeout(() => {
      s.restartTimer = null;
      if (!s.wanted) return;
      s.restarts++;
      spawnWorker();
    }, delay);
  });
}

export function startWorker(): EmbeddedWorkerState {
  const s = sup();
  if (!embeddedEnabled()) return workerState();
  s.wanted = true;
  s.lastError = null;
  s.backoffMs = 2000;
  if (s.restartTimer) {
    clearTimeout(s.restartTimer);
    s.restartTimer = null;
  }
  // A Stop still winding down is let finish first, then the new worker starts.
  if (s.stopping) {
    void s.stopping.then(() => {
      if (sup().wanted) spawnWorker();
    });
  } else {
    spawnWorker();
  }
  return workerState();
}

/**
 * Ask the worker to stop after the job it is on; if it is still busy after the grace period
 * it is ended, and its job is put back in the queue.
 */
export async function stopWorker(): Promise<EmbeddedWorkerState> {
  const s = sup();
  s.wanted = false;
  if (s.restartTimer) {
    clearTimeout(s.restartTimer);
    s.restartTimer = null;
  }
  const child = s.child;
  if (!child) return workerState();
  if (s.stopping) {
    await s.stopping;
    return workerState();
  }

  s.stopping = new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      remember("worker busy with a job · ending it and putting the job back in the queue");
      child.kill("SIGKILL");
    }, STOP_GRACE_MS);
    child.once("exit", () => clearTimeout(timer));
    // Resolved once the exit handler above has requeued (it clears `s.child` last).
    const poll = setInterval(() => {
      if (s.child !== child) {
        clearInterval(poll);
        resolveStop();
      }
    }, 50);
    try {
      if (child.connected) child.send({ type: "stop" });
      else child.kill("SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  });
  await s.stopping;
  s.stopping = null;
  return workerState();
}

/** A job was just queued: skip the rest of the worker's idle wait. */
export function wakeWorker(): void {
  const child = sup().child;
  if (!child?.connected) return;
  try {
    child.send({ type: "wake" });
  } catch {
    // The worker is between exit and restart; it polls on boot anyway.
  }
}

export function workerState(): EmbeddedWorkerState {
  const s = sup();
  return {
    enabled: embeddedEnabled(),
    wanted: s.wanted,
    running: !!s.child && s.child.exitCode === null,
    pid: s.child?.pid ?? null,
    startedAt: s.child && s.startedAt ? s.startedAt.toISOString() : null,
    restarts: s.restarts,
    lastError: s.lastError,
    log: [...s.log],
  };
}

/** Called once from `instrumentation.ts` when the server boots. */
export function autostartWorker(): void {
  if (!autostartEnabled() || truthy(process.env.WORKER_ONCE)) return;
  const s = sup();
  if (s.wanted || s.child) return;
  startWorker();
  // The server going away takes its worker with it (the IPC channel closing does too,
  // this only makes it prompt).
  const end = () => {
    sup().wanted = false;
    sup().child?.kill("SIGTERM");
  };
  process.once("exit", end);
}

/**
 * The worker this server ran was ended mid-job (Stop after the grace period, or a crash).
 * Its heartbeat still names that job, and a fresh worker would read it as another live
 * worker's and leave it `running` for ever; put the job back to `pending` and clear the
 * heartbeat so the next worker resumes it.
 */
async function requeueInterruptedJob(): Promise<void> {
  const db = getDb();
  const [beat] = await db
    .select({ currentJobId: workerStatus.currentJobId })
    .from(workerStatus)
    .where(eq(workerStatus.id, 1))
    .limit(1);
  if (!beat?.currentJobId) return;
  await db
    .update(jobs)
    .set({ status: "pending" })
    .where(and(eq(jobs.id, beat.currentJobId), eq(jobs.status, "running")));
  await db
    .update(workerStatus)
    .set({ currentJobId: null, lastSeenAt: new Date(0) })
    .where(eq(workerStatus.id, 1));
  remember(`job #${beat.currentJobId} put back in the queue`);
}
