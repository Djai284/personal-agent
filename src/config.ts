import { z } from "zod";

/** Every env var the service reads, validated once (lazily, so pure modules are testable). */
const phoneList = z
  .string()
  .default("")
  .transform((s) => new Set(s.split(",").map((p) => p.trim()).filter(Boolean)));

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HOST: z.string().min(1).default("::"),
  NODE_ENV: z.string().default("development"),

  AGENTPHONE_API_KEY: z.string().min(1),
  AGENTPHONE_BASE_URL: z.url().default("https://api.agentphone.ai"),
  // The agent whose number users text. Outbound texts and calls go from it.
  AGENTPHONE_AGENT_ID: z.string().min(1),
  // The line texts are sent from when the agent has more than one number.
  // Unset: AgentPhone picks one of the agent's numbers.
  AGENTPHONE_NUMBER_ID: z.string().default(""),
  AGENTPHONE_WEBHOOK_SECRET: z.string().default(""),

  ANTHROPIC_API_KEY: z.string().min(1),
  CLAUDE_MODEL: z.string().default("claude-opus-5-5"),
  // Anthropic-hosted web search ($10 per 1,000 searches) and fetch. On by default.
  WEB_TOOLS: z.enum(["true", "false", "1", "0", ""]).default("true").transform((v) => v !== "false" && v !== "0"),
  // Phone calls need fast turns, so they think less than texts by default.
  CLAUDE_VOICE_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),
  CLAUDE_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  // How long to wait after someone's latest text before answering, so a burst
  // (e.g. a message and then its link) gets one reply. 0 answers each text alone.
  TEXT_BATCH_MS: z.coerce.number().int().min(0).max(30_000).default(1_500),
  // The wait when their latest text looks unfinished ("Book under Jai:").
  TEXT_BATCH_UNFINISHED_MS: z.coerce.number().int().min(0).max(30_000).default(5_000),

  // Base for /media and setup links. Defaults to Railway's public domain.
  PUBLIC_BASE_URL: z.string().default(""),
  RAILWAY_PUBLIC_DOMAIN: z.string().default(""),

  // 32 bytes base64; encrypts OAuth tokens at rest.
  TOKEN_ENCRYPTION_KEY: z.string().default(""),
  WHOOP_CLIENT_ID: z.string().default(""),
  WHOOP_CLIENT_SECRET: z.string().default(""),
  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  NOTION_CLIENT_ID: z.string().default(""),
  NOTION_CLIENT_SECRET: z.string().default(""),
  // Places API (New): lookup_place reads Google Maps links and finds businesses' numbers.
  GOOGLE_MAPS_API_KEY: z.string().default(""),

  // Shown on /privacy.
  PRIVACY_CONTACT_EMAIL: z.string().default(""),
  AGENT_PHONE_DISPLAY: z.string().default(""),

  // Empty = embedded PGlite under ./.data (local dev only).
  DATABASE_URL: z.string().default(""),

  // The only source of admin status (synced to users.is_admin on boot).
  ADMIN_PHONES: phoneList,
  // Off (default): only admins, ALLOWED_PHONES and numbers an admin invited by
  // text can start a conversation. On: anyone who texts the number gets onboarded.
  OPEN_SIGNUPS: z.enum(["true", "false", "1", "0", ""]).default("false").transform((v) => v === "true" || v === "1"),
  ALLOWED_PHONES: phoneList,
});

export type Config = z.infer<typeof EnvSchema>;

let cached: Config | undefined;

export function getConfig(): Config {
  if (!cached) {
    const parsed = EnvSchema.safeParse(process.env);
    if (!parsed.success) {
      throw new Error(`invalid environment:\n${z.prettifyError(parsed.error)}`);
    }
    cached = parsed.data;
    if (cached.NODE_ENV === "production" && !cached.DATABASE_URL) {
      throw new Error("DATABASE_URL is required in production");
    }
  }
  return cached;
}

export function publicBaseUrl(): string {
  const cfg = getConfig();
  if (cfg.PUBLIC_BASE_URL) return cfg.PUBLIC_BASE_URL.replace(/\/$/, "");
  if (cfg.RAILWAY_PUBLIC_DOMAIN) return `https://${cfg.RAILWAY_PUBLIC_DOMAIN}`;
  return `http://localhost:${cfg.PORT}`;
}
