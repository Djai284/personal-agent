import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runTool } from "../src/agent/tools.js";
import { addEntry, upsertEntries } from "../src/data.js";
import { initDb } from "../src/db/index.js";
import { completeGmailConnect, gmailAccounts, messageText } from "../src/integrations/gmail.js";
import { completeNotionConnect, pageProperties, propValue, syncNotion, titleFor } from "../src/integrations/notion.js";
import { createUser, getUser } from "../src/users.js";

beforeAll(async () => {
  await initDb("", { memory: true });
});
afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const b64 = (s: string) => Buffer.from(s).toString("base64url");

describe("gmail", () => {
  it("extracts plain text, falling back to stripped HTML", () => {
    expect(messageText({ mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: b64("hi there") } }, { mimeType: "text/html", body: { data: b64("<b>x</b>") } }] })).toBe("hi there");
    expect(messageText({ mimeType: "text/html", body: { data: b64("<p>Pay&nbsp;invoice</p><style>x{}</style><br>by Friday") } })).toBe("Pay invoice\n\nby Friday");
  });

  it("connects inboxes by address and searches across them", async () => {
    const tokenBodies: string[] = [];
    let profile = "Jai@Gmail.com";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("oauth2.googleapis.com/token")) {
          tokenBodies.push(String(init?.body));
          return json({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
        }
        if (url.endsWith("/profile")) return json({ emailAddress: profile });
        if (url.includes("/messages?")) return json({ messages: [{ id: "m1" }] });
        if (url.includes("/messages/m1?format=metadata"))
          return json({ id: "m1", threadId: "t", snippet: "Your bill is due", labelIds: ["UNREAD", "IMPORTANT", "INBOX"], payload: { headers: [{ name: "From", value: "Bank <a@b.com>" }, { name: "Subject", value: "Bill due" }] } });
        return json({}, 404);
      }),
    );
    const u = await createUser("+15553000001", false);
    expect(await completeGmailConnect(u.id, "code1")).toBe("jai@gmail.com");
    profile = "other@gmail.com";
    await completeGmailConnect(u.id, "code2");
    expect((await gmailAccounts(u.id)).sort()).toEqual(["jai@gmail.com", "other@gmail.com"]);
    expect(tokenBodies[0]).toContain("grant_type=authorization_code");

    const r = await runTool("search_email", { query: "is:unread newer_than:1d" }, { user: u }, true);
    expect(r).toMatchObject({ ok: true, count: 2 });
    expect((r as unknown as { results: Array<{ subject: string; unread: boolean; labels: string[] }> }).results[0]).toMatchObject({ subject: "Bill due", unread: true, labels: ["IMPORTANT"] });
    // Another user sees none of it.
    const other = await createUser("+15553000002", false);
    expect(await runTool("search_email", { query: "x" }, { user: other })).toMatchObject({ ok: false });
    expect(await runTool("read_email", { account: "jai@gmail.com", id: "m1abcdef" }, { user: other })).toMatchObject({ ok: false });
  });
});

describe("notion mapping", () => {
  it("picks a sensible title and coerces values to column types", () => {
    expect(titleFor("meals", { calories: 500, description: "Chipotle bowl" })).toBe("Chipotle bowl");
    expect(titleFor("x", { qty: 3 })).toBe("qty: 3");
    expect(propValue("number", "12.5")).toEqual({ number: 12.5 });
    expect(propValue("number", "lots")).toBeUndefined();
    expect(propValue("rich_text", { a: 1 })).toEqual({ rich_text: [{ type: "text", text: { content: '{"a":1}' } }] });
  });
});

describe("notion sync", () => {
  it("creates a root page and per-collection databases, adds columns, updates and doesn't skip same-timestamp rows", async () => {
    const calls: Array<{ method: string; path: string; body: any }> = [];
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const path = url.replace("https://api.notion.com/v1", "");
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method: init?.method ?? "GET", path, body });
        if (path === "/oauth/token") return json({ access_token: "nt", refresh_token: "nr", workspace_name: "Jai's Notion" });
        if (path === "/pages" && body?.parent?.type === "workspace") return json({ id: "root", url: "https://notion.so/root" });
        if (path === "/databases") return json({ id: `db-${++n}`, url: `https://notion.so/db-${n}`, data_sources: [{ id: `ds-${n}` }] });
        if (init?.method === "GET" || !init?.method) return json({ url: `https://notion.so${path}` });
        if (path === "/pages") return json({ id: `page-${++n}` });
        if (path.startsWith("/pages/") || path.startsWith("/data_sources/")) return json({});
        return json({ message: "unexpected" }, 404);
      }),
    );
    const u = await createUser("+15553000003", false);
    await runTool("update_profile", { timezone: "America/New_York" }, { user: u });
    await addEntry(u.id, "meals", { data: { description: "eggs", calories: 300 } });
    // 70 health rows written in one upsert share an updated_at (more than one sync batch).
    await upsertEntries(
      u.id,
      "health_metrics",
      "",
      Array.from({ length: 70 }, (_, i) => ({ data: { metric: "steps", qty: i }, occurredAt: new Date(Date.now() - i * 60_000), source: "apple_health", externalId: `s:${i}` })),
    );

    await completeNotionConnect(u.id, "code");
    expect(await syncNotion(u.id)).toBe(71);
    const dbCreates = calls.filter((c) => c.path === "/databases");
    expect(dbCreates).toHaveLength(2);
    expect(dbCreates[0]!.body.parent).toEqual({ type: "page_id", page_id: "root" });
    expect(Object.keys(dbCreates[0]!.body.initial_data_source.properties)).toEqual(expect.arrayContaining(["Name", "When", "calories", "description"]));

    // Nothing new: nothing pushed.
    expect(await syncNotion(u.id)).toBe(0);

    // A new key on an existing collection adds a column, then updates the same page.
    const user = (await getUser(u.id))!;
    const found = (await runTool("find_entries", { collection: "meals" }, { user })) as unknown as { entries: Array<{ id: number }> };
    calls.length = 0;
    await runTool("update_entry", { id: found.entries[0]!.id, data: { protein_g: 18 } }, { user });
    expect(await syncNotion(u.id)).toBe(1);
    expect(calls.find((c) => c.path.startsWith("/data_sources/"))?.body.properties).toEqual({ protein_g: { number: {} } });
    const patch = calls.find((c) => c.method === "PATCH" && c.path.startsWith("/pages/"));
    expect(patch?.body.properties.protein_g).toEqual({ number: 18 });
    // Regression: the cursor must catch up (it used to re-push the last entry forever).
    expect(await syncNotion(u.id)).toBe(0);
    expect(await syncNotion(u.id)).toBe(0);

    // The agent can see the database link.
    const { listCollections } = await import("../src/data.js");
    expect((await listCollections(u.id)).find((c) => c.name === "meals")?.refs.notion_url).toMatch(/^https:\/\/notion\.so\/db-/);

    // Deleting trashes the Notion row.
    calls.length = 0;
    await runTool("delete_entry", { id: found.entries[0]!.id }, { user });
    await new Promise((r) => setTimeout(r, 500));
    expect(calls.find((c) => c.body?.in_trash === true)).toBeTruthy();
  });

  it("maps photos and fixed columns", () => {
    const props = pageProperties(
      { name: "meals" } as any,
      { data: { description: "bowl", calories: 800 }, note: "lunch", occurredAt: new Date("2026-11-25T17:00:00Z"), source: "chat", media: ["https://x/media/a"], refs: {} } as any,
      { calories: "number", description: "rich_text" },
    );
    expect(props).toMatchObject({
      Name: { title: [{ text: { content: "bowl" } }] },
      When: { date: { start: "2026-11-25T17:00:00.000Z" } },
      Photos: { files: [{ type: "external", external: { url: "https://x/media/a" } }] },
      calories: { number: 800 },
    });
  });
});
