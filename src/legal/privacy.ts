/**
 * Public privacy policy (linked from the Whoop, Plaid, Notion and Google app
 * registrations). Keep it true to what the code does: update it whenever
 * data handling changes.
 */
export const PRIVACY_EFFECTIVE_DATE = "November 25, 2026";

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

export function privacyHtml(opts: { contactEmail: string; agentNumber: string }): string {
  const contact = opts.contactEmail
    ? `<a href="mailto:${esc(opts.contactEmail)}">${esc(opts.contactEmail)}</a>`
    : "the operator of this service";
  const number = opts.agentNumber ? esc(opts.agentNumber) : "the agent's phone number";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy Policy — Personal Agent</title>
<style>
  body { font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1a1a19; background: #fcfcfb; margin: 0; }
  main { max-width: 760px; margin: 0 auto; padding: 48px 24px 80px; }
  h1 { font-size: 30px; margin-bottom: 4px; } h2 { font-size: 20px; margin-top: 36px; }
  .muted { color: #6b6a65; } li { margin: 4px 0; } a { color: #2a78d6; }
  table { border-collapse: collapse; width: 100%; font-size: 15px; } th, td { text-align: left; padding: 8px; border-bottom: 1px solid #e7e6e2; vertical-align: top; }
  @media (prefers-color-scheme: dark) { body { background: #1a1a19; color: #f0efec; } .muted { color: #a3a29a; } th, td { border-color: #333; } a { color: #6aa7f0; } }
</style></head>
<body><main>
<h1>Privacy Policy</h1>
<p class="muted">Personal Agent · Effective ${PRIVACY_EFFECTIVE_DATE}</p>

<p>Personal Agent is a personal assistant you use by texting or calling ${number}. It keeps track of things you tell it (such as meals, workouts, belongings and routines), connects to services you choose to link (such as Whoop or Apple Health), and sends you the briefings and reminders you ask for. This policy explains what data the service collects, how it's used, and the choices you have.</p>

<h2>What we collect</h2>
<ul>
  <li><b>Your phone number and messages.</b> This includes texts, photos and PDFs you send, the agent's replies, and the conversation history needed to continue a conversation.</li>
  <li><b>What you tell the agent to remember.</b> This includes your name, timezone, settings, goals and targets, standing instructions, schedules, and the entries you log (for example meals with nutrition estimates, workouts, or items you own).</li>
  <li><b>Data from services you connect</b>, and only after you explicitly connect them:
    <ul>
      <li><b>Whoop</b>: your profile, body measurements, recovery, sleep, cycles (strain) and workouts, read through Whoop's API with the permissions you approve.</li>
      <li><b>Apple Health</b>: the health metrics and workouts that you choose to export from your iPhone to your private upload link.</li>
      <li><b>Gmail</b> (read-only): the agent searches and reads your email <em>when it needs to</em>, for example to find action items for your briefings or to answer your questions. Email isn't copied into our database. Only what the agent quotes back to you in a reply becomes part of your conversation history, plus any attachment (a PDF or image) it opens for you, which is stored like a photo you sent so it can read it and give you a link to it.</li>
      <li><b>Notion</b>: the agent <em>writes</em> the things you track into a "Personal Agent" page and databases in your workspace, and only touches the pages you share with it.</li>
    </ul>
  </li>
  <li><b>Basic technical logs</b>, such as timestamps, which features ran, and errors. We use them to keep the service running. Logs identify you only by the last four digits of your phone number, and don't contain message content.</li>
</ul>

<h2>How we use it</h2>
<ul>
  <li>To answer your messages, log what you ask it to log, and answer questions about your own data.</li>
  <li>To send the briefings, reminders and calls that you set up.</li>
  <li>To keep the service secure and working.</li>
</ul>
<p>We do <b>not</b> sell your data, use it for advertising, share it with data brokers, or use it to train AI models. Data from Whoop, Google and other connected services is used only to provide features to you.</p>
<p>Our use of information received from Google APIs follows the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements. Gmail data is never used for advertising, never transferred to others except as needed to provide the features you use, and never read by humans unless you ask us to for support, it's needed for security, or the law requires it.</p>

<h2>Who processes it</h2>
<p>To run the service, your data is processed by these providers, each under its own terms and privacy policy:</p>
<table>
  <tr><th>Provider</th><th>Why</th></tr>
  <tr><td>AgentPhone</td><td>Phone number, sending and receiving texts and calls</td></tr>
  <tr><td>Anthropic (Claude)</td><td>The AI model that reads your messages and relevant data to respond. Anthropic does not train models on data sent through its commercial API. When the agent looks something up on the web, it uses Anthropic's web search and fetch tools: the search terms and page addresses go to Anthropic's search provider and to the websites visited, never your other data.</td></tr>
  <tr><td>Railway</td><td>Hosting and database</td></tr>
  <tr><td>Whoop, Google (Gmail), Apple Health export apps</td><td>Only if you connect them, as the source of your data</td></tr>
  <tr><td>Notion</td><td>Only if you connect it, as the place your tracked data is copied for viewing</td></tr>
</table>
<p>We don't share your data with anyone else except when the law requires it.</p>

<h2>Storage and security</h2>
<ul>
  <li>Data is stored in a managed Postgres database and is always sent over encrypted (HTTPS) connections.</li>
  <li>Access tokens for connected services are encrypted at rest. Incoming webhooks are verified with signatures.</li>
  <li>Each user's data is kept separate, and one user can't access another's.</li>
  <li>Photos and documents (PDFs you send or email attachments the agent opens) are stored at private, unguessable links so the AI model can view them.</li>
</ul>

<h2>Retention and deletion</h2>
<ul>
  <li>Your data is kept until you delete it.</li>
  <li>You can ask the agent to delete any individual entry, setting, instruction or schedule at any time.</li>
  <li>Text <b>"delete all my data"</b> to permanently delete your account and everything in it. This includes your profile, history, entries, photos, documents and connections. The agent will ask you to confirm first.</li>
  <li>Disconnecting a service stops new data from it and deletes our stored access to it. You can also revoke access from that service directly, for example in the Whoop app, your Google Account permissions, or Notion's connections settings. Pages already written to your Notion stay there until you delete them.</li>
  <li>Copies of the text messages themselves may also be kept by AgentPhone and your mobile carrier under their own policies.</li>
</ul>

<h2>Your choices</h2>
<ul>
  <li>You can ask the agent what it has stored about you at any time.</li>
  <li>Connecting any outside service is optional.</li>
  <li>To stop using the service, delete your data as described above and stop texting the number.</li>
</ul>

<h2>Children</h2>
<p>The service isn't intended for anyone under 16, and we don't knowingly collect their data.</p>

<h2>Changes</h2>
<p>If this policy changes, we'll update the effective date above. If a change is significant, we'll let current users know by text.</p>

<h2>Contact</h2>
<p>Questions or requests: ${contact}.</p>
<p class="muted" style="margin-top:40px;font-size:14px"><a href="/">Home</a> · <a href="/terms">Terms of Service</a></p>
</main></body></html>`;
}
