import { NextResponse } from "next/server";
import { currentUserId } from "@/lib/auth";
import { getWorkerStatus } from "@/lib/queries";
import { startWorker, stopWorker, workerState } from "@/lib/workerSupervisor";

export const dynamic = "force-dynamic";

/** What the header badge shows (heartbeat + embedded worker), plus the worker's recent log. */
export async function GET() {
  if (!currentUserId()) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ status: await getWorkerStatus(), log: workerState().log });
}

/**
 * `{ "action": "start" }` or `{ "action": "stop" }`. Stop lets the worker finish between
 * jobs; a worker still busy after the grace period is ended and its job goes back to
 * `pending`, so Start resumes it rather than leaving a `running` row nobody owns.
 */
export async function POST(req: Request) {
  if (!currentUserId()) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let action: unknown;
  try {
    action = ((await req.json()) as { action?: unknown })?.action;
  } catch {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  if (!workerState().enabled) {
    return NextResponse.json(
      { error: "This dashboard does not run a worker (WORKER_EMBEDDED=false)." },
      { status: 409 },
    );
  }

  if (action === "start") startWorker();
  else if (action === "stop") await stopWorker();
  else return NextResponse.json({ error: "action must be start or stop" }, { status: 400 });
  return NextResponse.json({ status: await getWorkerStatus(), log: workerState().log });
}
