import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { users } from "@dleads/db";
import { getDb } from "@/lib/db";
import { SESSION_COOKIE, createSessionCookie } from "@/lib/session";

export const dynamic = "force-dynamic";

// Best-effort brute-force brake: 10 failed attempts per IP per 15 minutes. It lives in
// memory, so on serverless hosting each warm instance counts separately — it slows a
// guessing script down, but a long random ADMIN_PASSWORD is still the real defence.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
const failures = new Map<string, { count: number; since: number }>();

function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "unknown";
}

function tooManyFailures(ip: string): boolean {
  const entry = failures.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.since > WINDOW_MS) {
    failures.delete(ip);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

function recordFailure(ip: string): void {
  const entry = failures.get(ip);
  if (!entry || Date.now() - entry.since > WINDOW_MS) failures.set(ip, { count: 1, since: Date.now() });
  else entry.count++;
}

export async function POST(req: Request) {
  let body: { email?: string; password?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  const ip = clientIp(req);
  if (tooManyFailures(ip)) {
    return NextResponse.json({ error: "Too many attempts. Try again in 15 minutes." }, { status: 429 });
  }

  const email = (body.email ?? "").trim().toLowerCase();
  const password = body.password ?? "";
  if (!email || !password) {
    return NextResponse.json({ error: "Email and password required" }, { status: 400 });
  }

  const [user] = await getDb().select().from(users).where(eq(users.email, email)).limit(1);
  if (!user) {
    recordFailure(ip);
    return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
  }

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    recordFailure(ip);
    return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
  }
  failures.delete(ip);

  const res = NextResponse.json({ ok: true, id: user.id });
  res.cookies.set(SESSION_COOKIE, createSessionCookie(user.id), {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 7 * 24 * 60 * 60,
  });
  return res;
}
