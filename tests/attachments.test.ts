import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runTool, toolResultContent, type ToolContext } from "../src/agent/tools.js";
import { queryEntries } from "../src/data.js";
import { initDb } from "../src/db/index.js";
import { completeGmailConnect, listAttachments } from "../src/integrations/gmail.js";
import { ingestInbound, isPdf, loadMedia, storeReadable } from "../src/media.js";
import { createUser } from "../src/users.js";

beforeAll(async () => {
  await initDb("", { memory: true });
});
afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const token = (url: string) => url.split("/media/")[1]!;

describe("stored files", () => {
  it("keeps PDFs as-is, images as JPEG, and rejects anything else", async () => {
    const u = await createUser("+15554000001", false);
    expect(isPdf(PDF)).toBe(true);
    expect(isPdf(Buffer.from("hello world"))).toBe(false);

    const pdf = await storeReadable(u.id, PDF);
    expect(pdf?.kind).toBe("pdf");
    expect(await loadMedia(token(pdf!.url))).toMatchObject({ contentType: "application/pdf" });
    expect(Buffer.from((await loadMedia(token(pdf!.url)))!.bytes).equals(PDF)).toBe(true);

    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#f00" } }).png().toBuffer();
    const photo = await storeReadable(u.id, png);
    expect(photo?.kind).toBe("photo");
    expect(await loadMedia(token(photo!.url))).toMatchObject({ contentType: "image/jpeg" });

    expect(await storeReadable(u.id, Buffer.from("just some text, not a file type"))).toBeUndefined();
  });

  it("ingests texted PDFs separately from photos", async () => {
    const u = await createUser("+15554000002", false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/m1/media")) return new Response(new Uint8Array(PDF));
        return new Response("junk video bytes here", { status: 200 });
      }),
    );
    const r = await ingestInbound(u.id, [
      "https://api.agentphone.ai/v1/messages/m1/media",
      "https://api.agentphone.ai/v1/messages/m2/media",
    ]);
    expect(r.photos).toEqual([]);
    expect(r.documents).toHaveLength(1);
  });
});

describe("email attachments", () => {
  const payload = {
    partId: "",
    mimeType: "multipart/mixed",
    parts: [
      { partId: "0", mimeType: "text/plain", filename: "", body: { data: Buffer.from("See attached Rx").toString("base64url") } },
      { partId: "1", mimeType: "application/pdf", filename: "rx.pdf", body: { attachmentId: "ATT-changes-every-fetch", size: PDF.length } },
      { partId: "2", mimeType: "video/mp4", filename: "clip.mp4", body: { attachmentId: "ATT2", size: 10 } },
    ],
  };

  it("lists named attachments by part id", () => {
    expect(listAttachments(payload)).toEqual([
      { part_id: "1", filename: "rx.pdf", mime_type: "application/pdf", size: PDF.length },
      { part_id: "2", filename: "clip.mp4", mime_type: "video/mp4", size: 10 },
    ]);
  });

  it("opens a PDF attachment, shows it to Claude and lets it be attached to an entry", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes("oauth2.googleapis.com/token")) return json({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
        if (url.endsWith("/profile")) return json({ emailAddress: "jai@gmail.com" });
        if (url.includes("/messages/msg123?format=full"))
          return json({ id: "msg123", threadId: "t", payload: { ...payload, headers: [{ name: "Subject", value: "RX" }] } });
        if (url.includes("/messages/msg123/attachments/ATT-changes-every-fetch")) return json({ data: PDF.toString("base64url") });
        if (url.includes("/messages/msg123/attachments/ATT2")) return json({ data: Buffer.from("not a pdf").toString("base64url") });
        return json({}, 404);
      }),
    );
    const u = await createUser("+15554000003", false);
    await completeGmailConnect(u.id, "code");

    const read = await runTool("read_email", { account: "jai@gmail.com", id: "msg123" }, { user: u });
    expect(read).toMatchObject({ ok: true, email: { attachments: [{ part_id: "1", filename: "rx.pdf" }, { part_id: "2" }] } });

    const ctx: ToolContext = { user: u, photos: [], documents: [] };
    const out = await runTool("open_email_attachment", { account: "jai@gmail.com", id: "msg123", part_id: "1" }, ctx);
    expect(out).toMatchObject({ ok: true, filename: "rx.pdf", kind: "pdf" });
    const link = (out as unknown as { link: string }).link;
    expect(link).toMatch(/^https:\/\/agent\.test\/media\//);
    expect(ctx.documents).toEqual([link]);

    // Claude gets the JSON and the document itself; the file list isn't serialized.
    const content = toolResultContent(out);
    expect(Array.isArray(content)).toBe(true);
    expect(content).toEqual([
      { type: "text", text: JSON.stringify({ ok: true, filename: "rx.pdf", kind: "pdf", link }) },
      { type: "document", source: { type: "url", url: link } },
    ]);
    expect(toolResultContent({ ok: true, x: 1 })).toBe('{"ok":true,"x":1}');

    // Attach to a task, and find_entries hands back the printable link.
    await runTool("log_entry", { collection: "tasks", data: { title: "Buy glasses" }, attach_photos: true }, ctx);
    const [task] = await queryEntries(u.id, { collection: "tasks" });
    expect(task!.media).toEqual([link]);
    const found = await runTool("find_entries", { collection: "tasks" }, ctx);
    expect(found).toMatchObject({ ok: true, entries: [{ attachments: [link] }] });

    // Unsupported types and unknown parts fail clearly.
    expect(await runTool("open_email_attachment", { account: "jai@gmail.com", id: "msg123", part_id: "2" }, ctx)).toMatchObject({ ok: false });
    expect(await runTool("open_email_attachment", { account: "jai@gmail.com", id: "msg123", part_id: "9" }, ctx)).toMatchObject({ ok: false });
    // Another user can't open it.
    const other = await createUser("+15554000004", false);
    expect(await runTool("open_email_attachment", { account: "jai@gmail.com", id: "msg123", part_id: "1" }, { user: other })).toMatchObject({ ok: false, error: "not linked" });
  });
});
