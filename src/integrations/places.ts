import { getConfig } from "../config.js";

/**
 * Google Maps links → place details (name, address, phone, hours) via the
 * Places API (New). Maps pages render in the browser, so web_fetch sees an
 * empty shell; this resolves the link ourselves and asks the API instead.
 */

const API = "https://places.googleapis.com/v1";
const FIELDS = [
  "id",
  "displayName",
  "formattedAddress",
  "nationalPhoneNumber",
  "internationalPhoneNumber",
  "websiteUri",
  "googleMapsUri",
  "businessStatus",
  "regularOpeningHours.weekdayDescriptions",
];
const MAX_REDIRECTS = 5;

export interface Place {
  name: string;
  address?: string;
  phone?: string;
  international_phone?: string;
  website?: string;
  maps_url?: string;
  status?: string;
  hours?: string[];
}

/** What a Maps URL tells us about the place it points at. */
export interface MapsTarget {
  placeId?: string;
  name?: string;
  query?: string;
  lat?: number;
  lng?: number;
}

export const placesConfigured = () => !!getConfig().GOOGLE_MAPS_API_KEY;

/** Google hosts a Maps link may live on or redirect through. Nothing else is fetched. */
function isGoogleHost(host: string): boolean {
  return (
    host === "maps.app.goo.gl" ||
    host === "goo.gl" ||
    /^((www|maps|consent)\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(host)
  );
}

export function isMapsUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (u.hostname === "maps.app.goo.gl") return true;
  if (u.hostname === "goo.gl") return u.pathname.startsWith("/maps");
  if (!isGoogleHost(u.hostname)) return false;
  return u.hostname.startsWith("maps.") || u.pathname.startsWith("/maps");
}

/** Follow a share link's redirects (Google hosts only) to the full Maps URL. */
export async function resolveMapsUrl(raw: string): Promise<string> {
  let url = raw;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const u = new URL(url);
    if (!isGoogleHost(u.hostname)) throw new Error(`link redirected off Google Maps (${u.hostname})`);
    // EU consent interstitial: the real page is in ?continue=.
    if (u.hostname.startsWith("consent.") && u.searchParams.get("continue")) {
      url = u.searchParams.get("continue")!;
      continue;
    }
    // Full Maps URLs already say what we need; only short links need a request.
    if (u.hostname !== "maps.app.goo.gl" && u.hostname !== "goo.gl") return url;
    const res = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(8000) });
    const next = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !next) throw new Error(`couldn't open the link (HTTP ${res.status})`);
    url = new URL(next, url).toString();
  }
  throw new Error("too many redirects");
}

const num = (s: string | undefined) => (s !== undefined && Number.isFinite(Number(s)) ? Number(s) : undefined);

/** Pull the place's id, name, search text and coordinates out of a full Maps URL. */
export function parseMapsUrl(raw: string): MapsTarget {
  const u = new URL(raw);
  const t: MapsTarget = {};
  const placeId = u.searchParams.get("query_place_id") ?? u.searchParams.get("place_id");
  if (placeId) t.placeId = placeId;

  const name = u.pathname.match(/\/maps\/place\/([^/]+)/)?.[1];
  if (name) t.name = decodeURIComponent(name.replace(/\+/g, " ")).trim();
  const q = u.searchParams.get("q") ?? u.searchParams.get("query") ?? u.pathname.match(/\/maps\/search\/([^/]+)/)?.[1];
  if (q) t.query = decodeURIComponent(q.replace(/\+/g, " ")).trim();

  // The pin (!3d<lat>!4d<lng>) is the place itself; @lat,lng is just the map view.
  const pin = raw.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  const view = u.pathname.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  const lat = num(pin?.[1] ?? view?.[1]);
  const lng = num(pin?.[2] ?? view?.[2]);
  if (lat !== undefined && lng !== undefined) Object.assign(t, { lat, lng });

  // A bare "q=40.7,-73.9" is coordinates, not a name.
  const coords = t.query?.match(/^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/);
  if (coords) {
    if (t.lat === undefined) Object.assign(t, { lat: Number(coords[1]), lng: Number(coords[2]) });
    delete t.query;
  }
  return t;
}

interface ApiPlace {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  websiteUri?: string;
  googleMapsUri?: string;
  businessStatus?: string;
  regularOpeningHours?: { weekdayDescriptions?: string[] };
}

function toPlace(p: ApiPlace): Place {
  const out: Place = { name: p.displayName?.text ?? "(unnamed)" };
  if (p.formattedAddress) out.address = p.formattedAddress;
  if (p.nationalPhoneNumber) out.phone = p.nationalPhoneNumber;
  if (p.internationalPhoneNumber) out.international_phone = p.internationalPhoneNumber;
  if (p.websiteUri) out.website = p.websiteUri;
  if (p.googleMapsUri) out.maps_url = p.googleMapsUri;
  if (p.businessStatus && p.businessStatus !== "OPERATIONAL") out.status = p.businessStatus.toLowerCase();
  if (p.regularOpeningHours?.weekdayDescriptions?.length) out.hours = p.regularOpeningHours.weekdayDescriptions;
  return out;
}

async function call(path: string, init: RequestInit, fields: string): Promise<unknown> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": getConfig().GOOGLE_MAPS_API_KEY,
      "X-Goog-FieldMask": fields,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(`Places API ${res.status}: ${body.error?.message ?? res.statusText}`.slice(0, 300));
  }
  return res.json();
}

export async function placeById(id: string): Promise<Place> {
  return toPlace((await call(`/places/${encodeURIComponent(id)}`, { method: "GET" }, FIELDS.join(","))) as ApiPlace);
}

/** Text search, biased toward a point when we have one (the Maps pin, say). */
export async function searchPlaces(text: string, near?: { lat: number; lng: number }, max = 3): Promise<Place[]> {
  const body: Record<string, unknown> = { textQuery: text, maxResultCount: max };
  if (near) body.locationBias = { circle: { center: { latitude: near.lat, longitude: near.lng }, radius: 500 } };
  const r = (await call("/places:searchText", { method: "POST", body: JSON.stringify(body) }, FIELDS.map((f) => `places.${f}`).join(","))) as {
    places?: ApiPlace[];
  };
  return (r.places ?? []).map(toPlace);
}

/** A Maps link (short or full) → the place(s) it points at, best match first. */
export async function lookupMapsLink(link: string): Promise<{ resolved_url: string; places: Place[] }> {
  const resolved = await resolveMapsUrl(link);
  const t = parseMapsUrl(resolved);
  const near = t.lat !== undefined && t.lng !== undefined ? { lat: t.lat, lng: t.lng } : undefined;
  if (t.placeId) return { resolved_url: resolved, places: [await placeById(t.placeId)] };
  const text = t.name ?? t.query;
  if (!text) throw new Error("couldn't tell which place this link points at; ask them for the name");
  return { resolved_url: resolved, places: await searchPlaces(text, near, t.name && near ? 1 : 3) };
}
