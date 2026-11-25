/**
 * Local simulator: runs messages through the real agent (Claude + tools) with
 * an in-memory database, printing replies instead of texting.
 *   npm run chat -- "hi" "I'm Sam, Eastern time" "had 2 eggs and toast"
 */
import { overrideSender } from "../src/agentphone/client.js";
import { handleInbound, composeScheduled } from "../src/agent/run.js";
import { initDb } from "../src/db/index.js";
import { queryEntries } from "../src/data.js";
import { createUser, getUser, listSchedules } from "../src/users.js";

const PHONE = process.env.CHAT_PHONE ?? "+15550009999";
await initDb("", { memory: true });
overrideSender(async (_to, text) => {
  console.log(`\x1b[36magent:\x1b[0m ${text}\n`);
  return true;
});
let user = await createUser(PHONE, false);
for (const msg of process.argv.slice(2)) {
  if (msg === "/brief") {
    user = (await getUser(user.id))!;
    const [s] = await listSchedules(user.id);
    if (s) console.log(`\x1b[33m[${s.label}]\x1b[0m ${await composeScheduled(user, s)}\n`);
    continue;
  }
  console.log(`\x1b[32myou:\x1b[0m ${msg}`);
  user = (await getUser(user.id))!;
  await handleInbound(user, { text: msg });
}
console.log("entries:", JSON.stringify((await queryEntries(user.id, {})).map((e) => ({ c: e.collection, d: e.data })), null, 1));
process.exit(0);
