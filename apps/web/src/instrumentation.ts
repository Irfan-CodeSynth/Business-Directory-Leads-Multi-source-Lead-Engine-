/**
 * Runs once when the Next.js server boots. In the Node runtime it starts the queue worker
 * as a child process (see lib/workerSupervisor), so starting the dashboard is enough to have
 * lead runs processed. Set WORKER_AUTOSTART=false to start it from the header instead, or
 * WORKER_EMBEDDED=false to never run it from this server.
 */
export async function register(): Promise<void> {
  // Written as a positive check so the edge bundle drops the import (child_process) entirely.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { autostartWorker } = await import("./lib/workerSupervisor");
    autostartWorker();
  }
}
