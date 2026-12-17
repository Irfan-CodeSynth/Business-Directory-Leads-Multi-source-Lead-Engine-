/**
 * One command for local use: `npm run dev`.
 *
 *   1. starts the bundled dev database (only when DATABASE_URL points at it and it is not
 *      already listening),
 *   2. applies migrations and the seed (both are idempotent),
 *   3. starts the dashboard, which starts the queue worker itself.
 *
 * Ctrl-C stops everything. Against Neon or another managed Postgres only step 3 runs.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { connect } from "node:net";
import { existsSync, readFileSync } from "node:fs";

function envUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  if (!existsSync(".env")) return "";
  const line = readFileSync(".env", "utf8")
    .split(/\r?\n/)
    .find((l) => /^\s*DATABASE_URL\s*=/.test(l));
  return line ? line.replace(/^\s*DATABASE_URL\s*=\s*/, "").replace(/^["']|["']$/g, "").trim() : "";
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const children: ChildProcess[] = [];
function run(args: string[]): ChildProcess {
  const child = spawn(npm, args, { stdio: "inherit", shell: process.platform === "win32" });
  children.push(child);
  return child;
}
function shutdown(code = 0): void {
  for (const child of children) child.kill("SIGINT");
  setTimeout(() => process.exit(code), 1500).unref();
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

async function main(): Promise<void> {
  if (!existsSync(".env")) {
    console.error("No .env at the repo root — run `cp .env.example .env` first.");
    process.exit(1);
  }
  const url = envUrl();
  const local = /^postgres(ql)?:\/\/(127\.0\.0\.1|localhost):5434\//.test(url);

  if (local && !(await listening(5434))) {
    console.log("starting the dev database on 5434…");
    run(["run", "db:dev"]);
    for (let i = 0; i < 60 && !(await listening(5434)); i++) await new Promise((r) => setTimeout(r, 500));
  }

  for (const script of ["db:migrate", "db:seed"]) {
    const res = spawnSync(npm, ["run", script], { stdio: "inherit", shell: process.platform === "win32" });
    if (res.status !== 0) {
      console.error(`${script} failed; fix the database connection in .env and try again.`);
      shutdown(1);
      return;
    }
  }

  const web = run(["run", "web"]);
  web.on("exit", (code) => shutdown(code ?? 0));
}

void main();
