/**
 * The guards the website crawler runs before it reads a page:
 *
 * - only public internet addresses. A lead's `website` comes from OpenStreetMap (anyone can
 *   edit it) or a pasted list, so `http://192.168.1.1/` or a redirect to it must not make
 *   the worker read a router or another machine on the network it runs from;
 * - the site's robots.txt, which the README promises this tool honours.
 */
import { isIP } from "node:net";

/** True for loopback, private, link-local, CGNAT, multicast and other non-public ranges. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return (
      lower === "::" ||
      lower === "::1" ||
      /^f[cd]/.test(lower) || // unique local fc00::/7
      /^fe[89ab]/.test(lower) || // link-local fe80::/10
      /^ff/.test(lower) // multicast
    );
  }
  return true; // not an address at all: refuse rather than guess
}

export type Lookup = (hostname: string) => Promise<string[]>;

/** Resolves every address a host answers to; one private address is enough to refuse it. */
export async function isPublicUrl(url: URL, lookup: Lookup): Promise<boolean> {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.port && url.port !== "80" && url.port !== "443") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  if (isIP(host)) return !isPrivateAddress(host);
  try {
    const addresses = await lookup(host);
    return addresses.length > 0 && addresses.every((a) => !isPrivateAddress(a));
  } catch {
    return false;
  }
}

interface RobotsGroup {
  agents: string[];
  rules: { allow: boolean; path: string }[];
}

function parseRobots(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((key === "allow" || key === "disallow") && current) {
      lastWasAgent = false;
      // An empty Disallow means "everything is allowed".
      if (value) current.rules.push({ allow: key === "allow", path: value });
    } else {
      lastWasAgent = false;
    }
  }
  return groups;
}

function ruleMatches(rulePath: string, path: string): number {
  // `*` matches anything, a trailing `$` anchors the end; the score is the rule length.
  const anchored = rulePath.endsWith("$");
  const body = anchored ? rulePath.slice(0, -1) : rulePath;
  const pattern = body.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${pattern}${anchored ? "$" : ""}`).test(path) ? body.length : -1;
}

/**
 * Whether robots.txt lets `userAgent` read `path`. The most specific group naming our
 * product token wins over `*`; within a group the longest matching rule wins, and
 * Allow beats Disallow on a tie (RFC 9309).
 */
export function robotsAllows(robotsTxt: string, userAgent: string, path: string): boolean {
  const groups = parseRobots(robotsTxt);
  const tokens = new Set(userAgent.toLowerCase().match(/[a-z_-]+/g) ?? []);
  const named = groups.filter((g) => g.agents.some((a) => a !== "*" && tokens.has(a)));
  const chosen = named.length ? named : groups.filter((g) => g.agents.includes("*"));
  let best = -1;
  let allowed = true;
  for (const rule of chosen.flatMap((g) => g.rules)) {
    const score = ruleMatches(rule.path, path);
    if (score > best || (score === best && score >= 0 && rule.allow)) {
      best = score;
      allowed = rule.allow;
    }
  }
  return allowed;
}
