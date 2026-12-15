import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const TOKEN_TTL_SECONDS = 12 * 60 * 60;

export function accessConfigurationError(): string | null {
  const password = process.env.OPENCREWBOT_ACCESS_PASSWORD;
  const secret = process.env.OPENCREWBOT_SESSION_SECRET;
  if (!password || password.length < 12) return "Set OPENCREWBOT_ACCESS_PASSWORD to a password of at least 12 characters.";
  if (!secret || secret.length < 32) return "Set OPENCREWBOT_SESSION_SECRET to a random secret of at least 32 characters.";
  return null;
}

function signingKey(): string {
  return `${process.env.OPENCREWBOT_SESSION_SECRET!}:${process.env.OPENCREWBOT_ACCESS_PASSWORD!}`;
}

function signature(payload: string): string {
  return createHmac("sha256", signingKey()).update(payload).digest("base64url");
}

function matches(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftHash, rightHash);
}

export function issueAccessToken(password: string): string | null {
  if (accessConfigurationError()) return null;
  const expected = process.env.OPENCREWBOT_ACCESS_PASSWORD!;
  if (!matches(password, expected)) return null;

  const payload = Buffer.from(JSON.stringify({
    version: 1,
    expiresAt: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
  })).toString("base64url");
  return `${payload}.${signature(payload)}`;
}

export function verifyAccessToken(token: string | null): boolean {
  if (!token || token.length > 2048 || accessConfigurationError()) return false;
  const separator = token.indexOf(".");
  if (separator <= 0 || separator === token.length - 1) return false;

  const payload = token.slice(0, separator);
  const suppliedSignature = token.slice(separator + 1);
  const expectedSignature = signature(payload);
  if (!matches(suppliedSignature, expectedSignature)) return false;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { version?: unknown; expiresAt?: unknown };
    return data.version === 1 && typeof data.expiresAt === "number" && data.expiresAt > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}
