import sharp from "sharp";

/** The agent's own contact card (vCard 3.0), so people can save it with a name and icon. */

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <rect width="256" height="256" fill="#2a78d6"/>
  <rect x="58" y="78" width="140" height="112" rx="28" fill="#ffffff"/>
  <circle cx="100" cy="128" r="14" fill="#2a78d6"/><circle cx="156" cy="128" r="14" fill="#2a78d6"/>
  <rect x="104" y="158" width="48" height="8" rx="4" fill="#2a78d6"/>
  <rect x="122" y="44" width="12" height="34" rx="6" fill="#ffffff"/><circle cx="128" cy="40" r="12" fill="#ffffff"/>
</svg>`;

let iconPng: Promise<Buffer> | undefined;
export function contactIcon(): Promise<Buffer> {
  iconPng ??= sharp(Buffer.from(ICON_SVG)).png().toBuffer();
  return iconPng;
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/,/g, "\\,").replace(/;/g, "\;").replace(/\n/g, "\\n");

/** Fold to 75-octet lines per RFC 2426 (continuations start with a space). */
function fold(line: string): string {
  const out: string[] = [];
  for (let i = 0; i < line.length; i += i === 0 ? 75 : 74) out.push((i === 0 ? "" : " ") + line.slice(i, i === 0 ? 75 : i + 74));
  return out.join("\r\n");
}

export async function contactVcf(opts: { name: string; phone: string; url: string }): Promise<string> {
  const photo = (await contactIcon()).toString("base64");
  const lines = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `N:;${esc(opts.name)};;;`,
    `FN:${esc(opts.name)}`,
    "ORG:Personal Agent",
    `TEL;TYPE=CELL,VOICE,pref:${opts.phone}`,
    `URL:${opts.url}`,
    `NOTE:${esc("Your personal agent. Text to track meals, lifts and anything else, ask about your day, or change your briefings.")}`,
    `PHOTO;ENCODING=b;TYPE=PNG:${photo}`,
    "END:VCARD",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}
