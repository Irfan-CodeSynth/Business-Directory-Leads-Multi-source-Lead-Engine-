/**
 * Website enrichment: fetch a handful of pages from the business's own site over
 * plain HTTP (no browser) and take its published emails, social links and phone.
 * Nothing here bypasses a login, a paywall or robots.txt — pages the site serves
 * anonymously, and allows crawlers to read, are the pages we read.
 */
import { completePhone } from "@dleads/db";
import { parseLocalBusiness } from "./jsonld.js";
import { lookup as dnsLookup } from "node:dns/promises";
import { extractSocials, socialNetworks, type SocialNetwork } from "./socials.js";
import { isPublicUrl, robotsAllows, type Lookup } from "./safeFetch.js";

export type PageFetcher = (url: string) => Promise<string | null>;

export interface EnrichConfig {
  maxPages: number;
  maxPageBytes: number;
  timeoutMs: number;
  delayMinMs: number;
  delayMaxMs: number;
  /** Hosts one job will visit, so a large run cannot turn into an open-ended crawl. */
  maxHosts: number;
  /** Different hosts read at the same time; one host is still read a page at a time. */
  concurrency: number;
  /** How long a cached observation stays trustworthy. */
  cacheDays: number;
  userAgent: string;
}

export function enrichConfig(overrides: Partial<EnrichConfig> = {}): EnrichConfig {
  const off = /^(false|0|no|off)$/i.test(process.env.ENRICH_ENABLED?.trim() ?? "");
  return {
    maxPages: Number(process.env.ENRICH_MAX_PAGES_PER_HOST ?? 3),
    maxPageBytes: Number(process.env.ENRICH_MAX_PAGE_BYTES ?? 2_000_000),
    timeoutMs: Number(process.env.ENRICH_TIMEOUT_MS ?? 12_000),
    delayMinMs: Number(process.env.ENRICH_DELAY_MIN_MS ?? 1500),
    delayMaxMs: Number(process.env.ENRICH_DELAY_MAX_MS ?? 3500),
    // Switching enrichment off is a request budget of zero hosts, so the one loop in
    // the pass is the only place that has to know about it.
    maxHosts: off ? 0 : Number(process.env.ENRICH_MAX_HOSTS ?? 300),
    concurrency: Math.max(1, Number(process.env.ENRICH_CONCURRENCY ?? 5) || 1),
    cacheDays: Number(process.env.ENRICH_CACHE_DAYS ?? 180),
    userAgent: process.env.ENRICH_USER_AGENT?.trim() || "Mozilla/5.0 (compatible; DirectoryLeads/0.1)",
    ...overrides,
  };
}

export interface FetchedPage {
  url: string;
  html: string;
}

/** What one host publishes about itself. */
export interface SiteDetails {
  emails: string[];
  socials: Partial<Record<SocialNetwork, string>>;
  phone: string | null;
}

// The bounded, anchored local part keeps a megabyte of inlined data from going quadratic.
const EMAIL_RE = /(?<![a-zA-Z0-9._%+\-])[a-zA-Z0-9._%+\-]{1,64}@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
const BAD_EMAIL_EXT = /\.(png|jpe?g|gif|svg|webp|avif|css|js|ico|bmp|mp4|webm)$/i;
// Template placeholders that ship inside page boilerplate.
const PLACEHOLDER_EMAIL_RE =
  /^(?:user|name|email|yourname|someone|admin|info|webmaster)@(?:domain|example|company|email|site)\.(?:com|org|net)$/i;

/** Error-tracking keys (`<32 hex>@sentry.io`) and template filler, which look like addresses. */
const TRACKER_EMAIL_RE = /@(?:[a-z0-9-]+\.)*(?:sentry\.io|wixpress\.com)$|^[0-9a-f]{24,}@/i;
const FILLER_EMAIL_RE = /^(?:filler@godaddy\.com|example@.*|.*@(?:mysite|yoursite|yourdomain|mailservice)\.com)$/i;

export function isJunkEmail(email: string): boolean {
  return (
    BAD_EMAIL_EXT.test(email) ||
    PLACEHOLDER_EMAIL_RE.test(email) ||
    TRACKER_EMAIL_RE.test(email) ||
    FILLER_EMAIL_RE.test(email)
  );
}

/** Undoes HTML entities and JSON escapes, so `info&#64;acme.com` and `https:\/\/x.com` read normally. */
function decodeText(text: string): string {
  const char = (code: number, raw: string) => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw);
  return text
    .replace(/\\u([0-9a-f]{4})/gi, (raw, hex) => char(parseInt(hex, 16), raw))
    .replace(/\\\//g, "/")
    .replace(/&#x([0-9a-f]{1,6});/gi, (raw, hex) => char(parseInt(hex, 16), raw))
    .replace(/&#(\d{1,7});/g, (raw, dec) => char(Number(dec), raw))
    .replace(/&commat;/gi, "@")
    .replace(/&period;/gi, ".")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

const CODE_RE = /<(script|style)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;

/** What a visitor can read or click, apart from the code the page ships with. */
function splitPage(html: string): { markup: string; code: string } {
  const code: string[] = [];
  const markup = html
    .replace(CODE_RE, (_all, tag: string, body: string) => {
      if (tag.toLowerCase() === "script") code.push(body);
      return " ";
    })
    .replace(/<!--[\s\S]*?-->/g, " ");
  return { markup: decodeText(markup), code: decodeText(code.join("\n")) };
}

/**
 * Emails from `mailto:` links and free text, lowercased, deduped, junk-filtered. Code
 * also carries font licences, plugin authors and tracker keys, so an address there only
 * counts on the site's own domain or in a field named `email`. The site's own domain
 * comes first, because the first address is the one the dashboard shows.
 */
export function extractEmails(html: string, host: string | null = null): string[] {
  const { markup, code } = splitPage(html);
  const found = new Set<string>();
  for (const match of markup.matchAll(/mailto:([^"'?>\s]+)/gi)) addEmail(found, safeDecode(match[1] ?? ""));
  for (const candidate of markup.match(EMAIL_RE) ?? []) addEmail(found, candidate);
  for (const match of code.matchAll(/"e-?mail(?:_?address)?"\s*:\s*"([^"\s]+@[^"\s]+)"/gi)) addEmail(found, match[1] ?? "");
  if (host) for (const candidate of code.match(EMAIL_RE) ?? []) if (onHost(candidate, host)) addEmail(found, candidate);

  return ownDomainFirst([...found].filter((e) => !isJunkEmail(e)), host).slice(0, 10);
}

function onHost(email: string, host: string): boolean {
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  return domain === host || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`);
}

function ownDomainFirst(emails: string[], host: string | null): string[] {
  if (!host) return emails;
  return [...emails.filter((e) => onHost(e, host)), ...emails.filter((e) => !onHost(e, host))];
}

/**
 * The number behind the page's "call us" links. Those are published to be dialled, unlike
 * digits in free text. A page linking more than three numbers is a list of branches, and
 * picking one would put the wrong phone on the lead. A link with digits missing only wins
 * when no other is complete.
 */
export function extractTelPhone(html: string, country?: string | null): string | null {
  const counts = new Map<string, { phone: string; uses: number }>();
  for (const match of splitPage(html).markup.matchAll(/href\s*=\s*["']?\s*tel:([^"'>]+)/gi)) {
    const phone = safeDecode(match[1] ?? "").replace(/(?:;|,|ext|x).*$/i, "").trim();
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15 || /^(\d)\1+$/.test(digits)) continue;
    const key = digits.slice(-10);
    const seen = counts.get(key);
    if (seen) seen.uses++;
    else counts.set(key, { phone, uses: 1 });
  }
  if (counts.size === 0 || counts.size > 3) return null;
  const linked = [...counts.values()];
  const complete = linked.filter(({ phone }) => completePhone(phone, country));
  return (complete.length ? complete : linked).reduce((best, next) => (next.uses > best.uses ? next : best)).phone;
}

function addEmail(set: Set<string>, email: string): void {
  const clean = email.trim().toLowerCase().replace(/[.,;:]+$/, "");
  if (clean.includes("@") && clean.length >= 6 && clean.length <= 100 && !clean.includes("@example.")) {
    set.add(clean);
  }
}

/**
 * The cache key. `www.acme.com` and `acme.com` are one business's one website, and
 * keying on the literal host would make a chain crawl the same pages twice.
 */
export function hostOf(website: string): string | null {
  try {
    const url = new URL(website.includes("://") ? website : `https://${website}`);
    const host = url.hostname.toLowerCase();
    return host.startsWith("www.") ? host.slice(4) : host || null;
  } catch {
    return null;
  }
}

/** `www.acme.com`, as map listings often write it, is a url once it has a scheme. */
function withScheme(website: string): string {
  const value = website.trim();
  return !/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && /^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#]\S*)?$/i.test(value)
    ? `https://${value}`
    : value;
}

const CONTACT_LINK_RE = /contact|get-?in-?touch|reach-?us/i;
const DETAIL_LINK_RE = /about|location|visit|find-?us|hours|catering|private-?(?:event|dining)|impressum/i;

/** The site's own links to its contact page, then to about/location pages, best first. */
export function contactLinks(html: string, pageUrl: string): string[] {
  const host = hostOf(pageUrl);
  const contact = new Set<string>();
  const detail = new Set<string>();
  for (const match of splitPage(html).markup.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"'#]+)[^>]*>([\s\S]{0,300}?)<\/a>/gi)) {
    let url: URL;
    try {
      url = new URL(match[1]!.trim(), pageUrl);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || hostOf(url.href) !== host) continue;
    if (/\.(?:pdf|jpe?g|png|webp|gif|zip|docx?)$/i.test(url.pathname)) continue;
    const label = `${url.pathname} ${match[2]!.replace(/<[^>]*>/g, " ")}`;
    if (CONTACT_LINK_RE.test(label)) contact.add(url.href);
    else if (DETAIL_LINK_RE.test(label)) detail.add(url.href);
  }
  return [...contact, ...detail];
}

export function candidateUrls(input: string): string[] {
  const website = withScheme(input);
  const urls = [website];
  try {
    const u = new URL(website);
    // Spends the page cap on the two pages that actually carry details before their
    // hyphenated spellings, which many sites do not serve at all.
    for (const path of ["/contact", "/about", "/contact-us", "/about-us", "/contactus"]) {
      urls.push(`${u.origin}${path}`);
    }
  } catch {
    /* not a url we can extend */
  }
  return urls;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Fetches up to `maxPages` candidate pages, pacing itself so a chain of stores on one
 * domain cannot look like an attack. A page that fails is simply skipped: a dead
 * contact page must not lose the homepage.
 */
export async function crawlSite(
  website: string,
  fetchPage: PageFetcher,
  config: Partial<EnrichConfig> = {},
): Promise<FetchedPage[]> {
  const { maxPages, delayMinMs, delayMaxMs } = enrichConfig(config);
  const pages: FetchedPage[] = [];
  const guesses = candidateUrls(website);
  const queue = [...guesses];
  const asked = new Set<string>();
  const pageKey = (url: string) => url.replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();

  while (queue.length && asked.size < maxPages) {
    const url = queue.shift()!;
    if (asked.has(pageKey(url))) continue;
    if (asked.size > 0) await sleep(delayMinMs + Math.random() * Math.max(0, delayMaxMs - delayMinMs));
    const first = asked.size === 0;
    asked.add(pageKey(url));
    const html = await fetchPage(url);
    if (html) pages.push({ url, html });
    // The site knows where its contact page is; the guesses are for when it does not say.
    if (first && html) queue.unshift(...contactLinks(html, url));
    // A listing's deep link goes stale long before the site does.
    else if (first && URL.canParse(url)) queue.unshift(new URL(url).origin);
  }
  return pages;
}

/** Merges everything the crawled pages publish about the business; `country` reads local phone formats. */
export function detailsFromPages(pages: FetchedPage[], country?: string | null): SiteDetails {
  const host = pages[0] ? hostOf(pages[0].url) : null;
  const emails = new Set(pages.flatMap((p) => extractEmails(p.html, host)));
  // Links a visitor can click outrank urls that only appear in the page's code.
  const parts = pages.map((p) => splitPage(p.html));
  const socials: Partial<Record<SocialNetwork, string>> = {
    ...extractSocials(parts.map((p) => p.code).join("\n")),
    ...extractSocials(parts.map((p) => p.markup).join("\n")),
  };
  const phones: string[] = [];

  for (const page of pages) {
    const structured = parseLocalBusiness(page.html);
    for (const email of structured.emails) if (!isJunkEmail(email)) emails.add(email);
    for (const network of socialNetworks) {
      if (structured.socials[network] && !socials[network]) socials[network] = structured.socials[network];
    }
    // Only a number the site itself published as one. A free-text phone regex over
    // arbitrary HTML turns order numbers and dates into "contact details".
    phones.push(...structured.phones);
  }
  for (const page of pages) {
    const linked = extractTelPhone(page.html, country);
    if (linked) phones.push(linked);
  }
  // An incomplete number is still returned when it is all there is: the observation is
  // shared by runs in other countries, and `fillPhone` refuses what its run cannot read.
  const phone = phones.find((value) => completePhone(value, country)) ?? phones[0] ?? null;

  return { emails: ownDomainFirst([...emails], host).slice(0, 10), socials, phone };
}

export interface FetchPageDeps {
  fetch?: typeof fetch;
  /** DNS resolution, injected by tests. */
  lookup?: Lookup;
}

const MAX_REDIRECTS = 5;

const defaultLookup: Lookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

/**
 * The real fetcher: `maxPageBytes` cap and a `timeoutMs` budget that covers the whole
 * page, body included (a server that sends headers and then trickles bytes must not
 * stall a job). Every hop, redirects included, has to resolve to a public address, and
 * the site's robots.txt is read once per origin and obeyed.
 */
export function makeFetchPage(config: Partial<EnrichConfig> = {}, deps: FetchPageDeps = {}): PageFetcher {
  const { maxPageBytes, timeoutMs, userAgent } = enrichConfig(config);
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const lookup = deps.lookup ?? defaultLookup;
  const robotsCache = new Map<string, Promise<string>>();
  const headers = { "user-agent": userAgent, accept: "text/html,application/xhtml+xml", "accept-language": "en-US,en;q=0.9" };

  /** GET with manual redirects, each target checked before it is requested. */
  async function get(start: URL, signal: AbortSignal, accept?: string): Promise<Response | null> {
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!(await isPublicUrl(url, lookup))) return null;
      const res = await doFetch(url.toString(), {
        redirect: "manual",
        signal,
        headers: accept ? { ...headers, accept } : headers,
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        await res.body?.cancel().catch(() => {});
        url = new URL(res.headers.get("location")!, url);
        continue;
      }
      return res;
    }
    return null;
  }

  function robotsFor(origin: URL, signal: AbortSignal): Promise<string> {
    const key = origin.origin;
    let cached = robotsCache.get(key);
    if (!cached) {
      cached = (async () => {
        try {
          const res = await get(new URL("/robots.txt", origin), signal, "text/plain");
          // A missing robots.txt (4xx) allows everything; so does one we cannot read.
          return res?.ok ? (await res.text()).slice(0, 200_000) : "";
        } catch {
          return "";
        }
      })();
      robotsCache.set(key, cached);
    }
    return cached;
  }

  return async (url: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const target = new URL(url);
      const robots = await robotsFor(target, controller.signal);
      if (robots && !robotsAllows(robots, userAgent, target.pathname + target.search)) return null;

      const res = await get(target, controller.signal);
      if (!res || !res.ok) return null;
      if (!(res.headers.get("content-type") ?? "").includes("html")) return null;

      const reader = res.body?.getReader();
      if (!reader) return null;
      const decoder = new TextDecoder();
      let html = "";
      let received = 0;
      while (received < maxPageBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value?.byteLength ?? 0;
        html += decoder.decode(value ?? new Uint8Array(), { stream: true });
      }
      await reader.cancel().catch(() => {});
      return html;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export { extractSocials };
