/**
 * Public home page and terms of service (required by Google's OAuth consent
 * screen, Notion and Whoop). Keep the terms true to what the service does.
 */
export const TERMS_EFFECTIVE_DATE = "November 25, 2026";

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

const STYLE = `
  body { font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1a1a19; background: #fcfcfb; margin: 0; }
  main { max-width: 760px; margin: 0 auto; padding: 48px 24px 64px; }
  h1 { font-size: 34px; margin: 0 0 6px; letter-spacing: -0.01em; } h2 { font-size: 20px; margin-top: 36px; }
  .muted { color: #6b6a65; } li { margin: 4px 0; } a { color: #2a78d6; }
  .num { font-size: 26px; font-weight: 650; margin: 18px 0 4px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; margin-top: 16px; }
  .card { border: 1px solid #e7e6e2; border-radius: 12px; padding: 14px 16px; background: #fff; }
  .card b { display: block; margin-bottom: 4px; }
  footer { border-top: 1px solid #e7e6e2; margin-top: 48px; padding-top: 16px; font-size: 14px; }
  footer a { margin-right: 16px; }
  @media (prefers-color-scheme: dark) {
    body { background: #1a1a19; color: #f0efec; } .muted { color: #a3a29a; } a { color: #6aa7f0; }
    .card { background: #222220; border-color: #333; } footer { border-color: #333; }
  }`;

function layout(title: string, body: string, contactEmail: string): string {
  const contact = contactEmail ? `<a href="mailto:${esc(contactEmail)}">Contact</a>` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head>
<body><main>${body}
<footer class="muted"><a href="/">Home</a><a href="/privacy">Privacy Policy</a><a href="/terms">Terms of Service</a>${contact}</footer>
</main></body></html>`;
}

export function homeHtml(opts: { contactEmail: string; agentNumber: string }): string {
  const num = opts.agentNumber ? esc(opts.agentNumber) : "";
  const sms = opts.agentNumber ? `sms:${opts.agentNumber.replace(/[^\d+]/g, "")}` : "";
  return layout(
    "Personal Agent",
    `<h1>Personal Agent</h1>
<p class="muted">A personal assistant you text. It tracks your life, answers questions about it, and checks in when you want it to.</p>
${num ? `<p class="num"><a href="${sms}">${num}</a></p><p class="muted">Text it to get started.</p>` : ""}

<div class="grid">
  <div class="card"><b>Track anything</b>Meals from a photo (with calorie and protein estimates), lifts, the things you own, purchases, or anything else you want to keep track of.</div>
  <div class="card"><b>Ask about yourself</b>"How much protein today?" "What did I bench last week?" "Do I own an HDMI cable?"</div>
  <div class="card"><b>Briefings on your schedule</b>Briefings and reminders by text or call, at the times you choose, with sleep, recovery, intake and email action items. Change anything just by asking.</div>
  <div class="card"><b>Connect what you use</b>Whoop, Apple Health, Gmail (read-only) and Notion, all optional. Your Notion becomes a live view of everything it tracks.</div>
</div>

<h2>You're in control</h2>
<ul>
  <li>Your agent works the way you tell it to: times, tone, what to include and what to leave out.</li>
  <li>Integrations are opt-in and can be disconnected at any time.</li>
  <li>Text "delete all my data" to erase everything. See the <a href="/privacy">Privacy Policy</a>.</li>
</ul>`,
    opts.contactEmail,
  );
}

export function termsHtml(opts: { contactEmail: string; agentNumber: string }): string {
  const contact = opts.contactEmail ? `<a href="mailto:${esc(opts.contactEmail)}">${esc(opts.contactEmail)}</a>` : "the operator of this service";
  return layout(
    "Terms of Service — Personal Agent",
    `<h1>Terms of Service</h1>
<p class="muted">Personal Agent · Effective ${TERMS_EFFECTIVE_DATE}</p>

<p>These terms apply when you use Personal Agent ("the service"), a personal assistant you use by text message or phone call${opts.agentNumber ? ` at ${esc(opts.agentNumber)}` : ""}. By using the service you agree to these terms. If you don't agree, please don't use it.</p>

<h2>1. The service</h2>
<p>Personal Agent uses AI to keep track of information you give it and to answer your questions. It also sends you the messages and calls you schedule, and reads from or writes to third-party services you choose to connect. Features may change, and the service may be unavailable at times.</p>

<h2>2. Eligibility and your account</h2>
<ul>
  <li>You must be at least 16 years old to use the service.</li>
  <li>Your account is tied to your phone number. You're responsible for activity from your number, and for keeping any private links the service gives you (such as an upload or connection link) to yourself.</li>
</ul>

<h2>3. Messages and calls</h2>
<ul>
  <li>By texting the service you agree to receive replies. You also agree to receive the recurring messages and calls you set up, such as briefings and reminders.</li>
  <li>You can change or stop any of them by asking the agent. To stop everything, text "delete all my data" or stop using the service.</li>
  <li>Standard message and data rates from your carrier may apply.</li>
</ul>

<h2>4. AI output: not professional advice</h2>
<ul>
  <li>Responses are generated by AI and can be wrong or incomplete. This includes calorie and nutrition estimates, health and fitness summaries, and summaries of your email or finances.</li>
  <li>The service doesn't give medical, nutritional, financial, legal or other professional advice. Check anything important yourself, and consult a qualified professional for decisions about your health, money or legal matters.</li>
  <li><b>The service isn't for emergencies.</b> It can't contact emergency services. In an emergency, call your local emergency number (911 in the US).</li>
</ul>

<h2>5. Acceptable use</h2>
<p>You agree not to:</p>
<ul>
  <li>use the service for anything unlawful, or to harass, threaten or harm anyone;</li>
  <li>send content you don't have the right to share;</li>
  <li>try to access other users' data;</li>
  <li>interfere with or overload the service;</li>
  <li>use it to send spam or unsolicited messages.</li>
</ul>
<p>We may suspend or end access for anyone who breaks these rules.</p>

<h2>6. Your content and data</h2>
<ul>
  <li>You own the content you send and the data you track.</li>
  <li>You give us permission to store and process it only as needed to run the service for you, as described in the <a href="/privacy">Privacy Policy</a>.</li>
  <li>You can delete your data at any time.</li>
</ul>

<h2>7. Third-party services</h2>
<p>Connecting Whoop, Apple Health export apps, Google (Gmail), Notion or other services is optional. Those services have their own terms and privacy policies, which apply to your use of them. We aren't responsible for third-party services, and access to them may change outside our control.</p>

<h2>8. No warranty</h2>
<p>The service is provided "as is" and "as available", without warranties of any kind, express or implied. This includes warranties of accuracy, reliability, fitness for a particular purpose, and non-infringement.</p>

<h2>9. Limitation of liability</h2>
<p>To the fullest extent the law allows, the operator of Personal Agent isn't liable for any indirect, incidental, special, consequential or punitive damages, or for lost data, profits or opportunities, arising from your use of the service. Total liability for any claim relating to the service is limited to the amount you paid for it in the 12 months before the claim, if any.</p>

<h2>10. Ending use</h2>
<p>You can stop using the service at any time, and delete your data by texting "delete all my data". We may change, suspend or discontinue the service, or your access to it, at any time.</p>

<h2>11. Changes to these terms</h2>
<p>If these terms change, we'll update the effective date above. If a change is significant, we'll let current users know by text. Continuing to use the service after a change means you accept the updated terms.</p>

<h2>12. Contact</h2>
<p>Questions: ${contact}.</p>`,
    opts.contactEmail,
  );
}
