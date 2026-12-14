import { existsSync, mkdirSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import type { AppStatus } from "@/lib/shared/types";

// The data folder is chosen at runtime, so keep the bundler from tracing it.
export const DATA_DIR = resolve(/*turbopackIgnore: true*/ process.env.OPENCREWBOT_DATA_DIR || "./data");
export const WORKSPACES_DIR = resolve(DATA_DIR, "workspaces");
mkdirSync(WORKSPACES_DIR, { recursive: true });

// The app was called CrewRoom before; carry an existing database over once.
const APP_DB_PATH = resolve(DATA_DIR, "opencrewbot.db");
const LEGACY_DB_PATH = resolve(DATA_DIR, "crewroom.db");
if (!existsSync(APP_DB_PATH) && existsSync(LEGACY_DB_PATH)) renameSync(LEGACY_DB_PATH, APP_DB_PATH);

export const APP_DB_URL = `file:${APP_DB_PATH}`;
export const POSTGRES_URL = process.env.OPENCREWBOT_DATABASE_URL || process.env.DATABASE_URL;
export const APP_DATABASE_URL = POSTGRES_URL?.trim() || APP_DB_URL;
export const MASTRA_DB_URL = `file:${resolve(DATA_DIR, "mastra.db")}`;

/** The single local owner every bot thread belongs to. */
export const OWNER_ID = "owner";

export const keys = {
  huggingFace: () => Boolean(process.env.HUGGINGFACE_API_KEY),
  groq: () => Boolean(process.env.GROQ_API_KEY),
  tavily: () => Boolean(process.env.TAVILY_API_KEY),
  jev: () => Boolean(process.env.TYPESAFE_API_KEY),
  browserbase: () => Boolean(process.env.BROWSERBASE_API_KEY),
  composio: () => Boolean(process.env.COMPOSIO_API_KEY),
};

/** Without a configured provider, bots run on a scripted local model so the UI still works. */
export const isMock = () => !keys.huggingFace() && !keys.groq();

export function appStatus(): AppStatus {
  return {
    mock: isMock(),
    keys: { huggingFace: keys.huggingFace(), groq: keys.groq(), tavily: keys.tavily(), jev: keys.jev(), browserbase: keys.browserbase(), composio: keys.composio() },
    dataDir: DATA_DIR,
  };
}
