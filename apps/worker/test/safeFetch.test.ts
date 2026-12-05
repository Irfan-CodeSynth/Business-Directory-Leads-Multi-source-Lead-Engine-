import { describe, expect, it } from "vitest";
import { isPrivateAddress, isPublicUrl, robotsAllows } from "../src/safeFetch.js";
import { makeFetchPage } from "../src/enrich.js";

const publicLookup = async () => ["93.184.216.34"];

describe("isPrivateAddress", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"])(
    "refuses %s",
    (ip) => expect(isPrivateAddress(ip)).toBe(true),
  );
  it.each(["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700::1111"])("allows %s", (ip) =>
    expect(isPrivateAddress(ip)).toBe(false),
  );
});

describe("isPublicUrl", () => {
  it("refuses localhost, odd ports and non-http schemes", async () => {
    expect(await isPublicUrl(new URL("http://localhost/"), publicLookup)).toBe(false);
    expect(await isPublicUrl(new URL("http://acme.com:8080/"), publicLookup)).toBe(false);
    expect(await isPublicUrl(new URL("file:///etc/passwd"), publicLookup)).toBe(false);
  });
  it("refuses a hostname that resolves to a private address", async () => {
    expect(await isPublicUrl(new URL("https://router.acme.com/"), async () => ["192.168.0.1"])).toBe(false);
    expect(await isPublicUrl(new URL("https://acme.com/"), publicLookup)).toBe(true);
  });
});

describe("robotsAllows", () => {
  const robots = ["User-agent: *", "Disallow: /private", "Allow: /private/contact", "", "User-agent: DirectoryLeads", "Disallow: /"].join("\n");

  it("applies the * group to other crawlers, longest rule winning", () => {
    expect(robotsAllows(robots, "SomeBot/1.0", "/contact")).toBe(true);
    expect(robotsAllows(robots, "SomeBot/1.0", "/private/x")).toBe(false);
    expect(robotsAllows(robots, "SomeBot/1.0", "/private/contact")).toBe(true);
  });
  it("prefers the group that names our crawler", () => {
    expect(robotsAllows(robots, "Mozilla/5.0 (compatible; DirectoryLeads/0.1)", "/contact")).toBe(false);
  });
  it("allows everything when the file is empty or only disallows nothing", () => {
    expect(robotsAllows("", "x", "/a")).toBe(true);
    expect(robotsAllows("User-agent: *\nDisallow:", "x", "/a")).toBe(true);
  });
});

function html(body: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(body, { status, headers: { "content-type": "text/html", ...headers } });
}

describe("makeFetchPage", () => {
  it("skips pages robots.txt disallows", async () => {
    const seen: string[] = [];
    const fetchPage = makeFetchPage({ userAgent: "TestBot/1" }, {
      lookup: publicLookup,
      fetch: async (url) => {
        seen.push(String(url));
        if (String(url).endsWith("/robots.txt")) return new Response("User-agent: *\nDisallow: /about", { status: 200 });
        return html("<p>hi</p>");
      },
    });
    expect(await fetchPage("https://acme.com/about")).toBeNull();
    expect(await fetchPage("https://acme.com/contact")).toBe("<p>hi</p>");
    expect(seen.filter((u) => u.endsWith("/robots.txt"))).toHaveLength(1);
  });

  it("does not follow a redirect into a private network", async () => {
    const fetchPage = makeFetchPage({ userAgent: "TestBot/1" }, {
      lookup: async (host) => (host === "acme.com" ? ["93.184.216.34"] : ["10.0.0.5"]),
      fetch: async (url) => {
        if (String(url).endsWith("/robots.txt")) return new Response("", { status: 404 });
        if (String(url).startsWith("https://acme.com")) return html("", 302, { location: "http://intranet.acme.com/" });
        return html("<p>secret</p>");
      },
    });
    expect(await fetchPage("https://acme.com/")).toBeNull();
  });

  it("gives up on a body that never finishes once the timeout passes", async () => {
    const fetchPage = makeFetchPage({ userAgent: "TestBot/1", timeoutMs: 50 }, {
      lookup: publicLookup,
      fetch: async (url, init) => {
        if (String(url).endsWith("/robots.txt")) return new Response("", { status: 404 });
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<p>slow"));
            init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
          },
        });
        return new Response(stream, { headers: { "content-type": "text/html" } });
      },
    });
    expect(await fetchPage("https://acme.com/")).toBeNull();
  });
});
