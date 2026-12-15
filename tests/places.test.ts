import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runTool } from "../src/agent/tools.js";
import { initDb } from "../src/db/index.js";
import { isMapsUrl, parseMapsUrl, resolveMapsUrl } from "../src/integrations/places.js";
import { createUser } from "../src/users.js";

const FULL =
  "https://www.google.com/maps/place/Joe's+Shanghai/@40.7155,-73.9982,17z/data=!3m1!4b1!4m6!3m5!1s0x89c25a2633a0a4b9:0x2c5b1e1c7a1a6b2b!8m2!3d40.7155623!4d-73.9979534!16s%2Fg%2F1tf3kx1v";
const JOES = {
  id: "ChIJjoes",
  displayName: { text: "Joe's Shanghai" },
  formattedAddress: "46 Bowery, New York, NY 10013, USA",
  nationalPhoneNumber: "(212) 233-8888",
  internationalPhoneNumber: "+1 212-233-8888",
  businessStatus: "OPERATIONAL",
  regularOpeningHours: { weekdayDescriptions: ["Monday: 11:00 AM – 10:00 PM"] },
};

beforeAll(async () => {
  await initDb("", { memory: true });
});
afterEach(() => vi.unstubAllGlobals());

describe("Maps URLs", () => {
  it("recognizes Maps links and nothing else", () => {
    expect(isMapsUrl("https://maps.app.goo.gl/AbC123xyz")).toBe(true);
    expect(isMapsUrl("https://goo.gl/maps/AbC123")).toBe(true);
    expect(isMapsUrl(FULL)).toBe(true);
    expect(isMapsUrl("https://maps.google.com/?q=Joe's+Shanghai")).toBe(true);
    expect(isMapsUrl("https://www.google.co.uk/maps/place/Dishoom")).toBe(true);
    expect(isMapsUrl("https://www.google.com/search?q=joes")).toBe(false);
    expect(isMapsUrl("https://evil.com/maps/place/x")).toBe(false);
    expect(isMapsUrl("https://google.com.evil.com/maps")).toBe(false);
    expect(isMapsUrl("not a url")).toBe(false);
  });

  it("reads the name and pin (not the map view) from a place URL", () => {
    expect(parseMapsUrl(FULL)).toEqual({ name: "Joe's Shanghai", lat: 40.7155623, lng: -73.9979534 });
  });

  it("reads search text, place ids and coordinate queries", () => {
    expect(parseMapsUrl("https://www.google.com/maps/search/?api=1&query=Katz%27s&query_place_id=ChIJkatz")).toMatchObject({
      placeId: "ChIJkatz",
      query: "Katz's",
    });
    expect(parseMapsUrl("https://maps.google.com/?q=40.7,-73.9")).toEqual({ lat: 40.7, lng: -73.9 });
    expect(parseMapsUrl("https://www.google.com/maps/search/joes+shanghai/@40.7,-73.99,15z")).toEqual({
      query: "joes shanghai",
      lat: 40.7,
      lng: -73.99,
    });
  });

  it("follows short-link redirects but never off Google", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/good")) return new Response(null, { status: 302, headers: { location: FULL } });
        if (url.endsWith("/bad")) return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/x" } });
        return new Response("nope", { status: 404 });
      }),
    );
    expect(await resolveMapsUrl("https://maps.app.goo.gl/good")).toBe(FULL);
    await expect(resolveMapsUrl("https://maps.app.goo.gl/bad")).rejects.toThrow(/off Google/);
    await expect(resolveMapsUrl("https://maps.app.goo.gl/gone")).rejects.toThrow(/404/);
  });
});

describe("lookup_place", () => {
  it("turns a short Maps link into the place's phone number", async () => {
    const u = await createUser("+15556000001", false);
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.startsWith("https://maps.app.goo.gl/")) return new Response(null, { status: 302, headers: { location: FULL } });
        if (url.endsWith("/places:searchText")) return Response.json({ places: [JOES] });
        return new Response("unexpected", { status: 500 });
      }),
    );
    const r = await runTool("lookup_place", { maps_url: "https://maps.app.goo.gl/AbC123xyz" }, { user: u });
    expect(r).toMatchObject({
      ok: true,
      places: [{ name: "Joe's Shanghai", phone: "(212) 233-8888", address: "46 Bowery, New York, NY 10013, USA" }],
    });
    const search = calls.find((c) => c.url.endsWith("/places:searchText"))!;
    expect(JSON.parse(String(search.init!.body))).toMatchObject({
      textQuery: "Joe's Shanghai",
      maxResultCount: 1,
      locationBias: { circle: { center: { latitude: 40.7155623, longitude: -73.9979534 } } },
    });
    const headers = search.init!.headers as Record<string, string>;
    expect(headers["X-Goog-Api-Key"]).toBe("maps-key");
    expect(headers["X-Goog-FieldMask"]).toContain("places.nationalPhoneNumber");
  });

  it("uses the place id directly when the link has one", async () => {
    const u = await createUser("+15556000002", false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) =>
        String(input).endsWith("/places/ChIJjoes") ? Response.json(JOES) : new Response("unexpected", { status: 500 }),
      ),
    );
    const r = await runTool(
      "lookup_place",
      { maps_url: "https://www.google.com/maps/search/?api=1&query=Joe%27s&query_place_id=ChIJjoes" },
      { user: u },
    );
    expect(r).toMatchObject({ ok: true, places: [{ phone: "(212) 233-8888" }] });
  });

  it("searches by name when there's no link", async () => {
    const u = await createUser("+15556000003", false);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ places: [JOES, { displayName: { text: "Joe's Shanghai Flushing" } }] })));
    const r = await runTool("lookup_place", { query: "Joe's Shanghai" }, { user: u });
    expect(r).toMatchObject({ ok: true });
    expect((r as unknown as { places: unknown[] }).places).toHaveLength(2);
  });

  it("refuses non-Maps links and empty input, and reports API errors", async () => {
    const u = await createUser("+15556000004", false);
    expect(await runTool("lookup_place", { maps_url: "https://example.com/x" }, { user: u })).toMatchObject({ ok: false });
    expect(await runTool("lookup_place", {}, { user: u })).toMatchObject({ ok: false });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "API key not valid" } }, { status: 400 })));
    const r = await runTool("lookup_place", { query: "x" }, { user: u });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toContain("API key not valid");
  });
});
