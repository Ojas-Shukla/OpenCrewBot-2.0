import { NextResponse, type NextRequest } from "next/server";
import { accessConfigurationError, verifyAccessToken } from "./lib/server/access";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const PUBLIC_API_PATHS = new Set(["/api/auth/login", "/api/health", "/api/workflows/cron"]);

function allowedHosts(): Set<string> {
  const extra = (process.env.OPENCREWBOT_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  const renderHost = process.env.RENDER_EXTERNAL_HOSTNAME?.trim().toLowerCase();
  return new Set([...LOCAL_HOSTS, ...extra, ...(renderHost ? [renderHost] : [])]);
}

function allowedOrigins(): Set<string> {
  return new Set(
    (process.env.OPENCREWBOT_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((origin) => {
        try {
          return new URL(origin.trim()).origin;
        } catch {
          return "";
        }
      })
      .filter(Boolean),
  );
}

function hostname(hostHeader: string | null): string {
  if (!hostHeader) return "";
  return hostHeader.startsWith("[") ? hostHeader.slice(0, hostHeader.indexOf("]") + 1) : hostHeader.split(":")[0];
}

function responseWithCors(response: NextResponse, origin: string | null): NextResponse {
  if (!origin) return response;
  response.headers.set("Access-Control-Allow-Origin", origin);
  response.headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  response.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  response.headers.set("Access-Control-Max-Age", "600");
  response.headers.append("Vary", "Origin");
  return response;
}

function forbidden(why: string, origin: string | null): NextResponse {
  return responseWithCors(
    NextResponse.json({ error: `Blocked: ${why}` }, { status: 403 }),
    origin,
  );
}

export function proxy(request: NextRequest) {
  const host = request.headers.get("host");
  if (!allowedHosts().has(hostname(host).toLowerCase())) {
    return forbidden("OpenCrewBot is not configured to serve this host.", null);
  }

  const requestOrigin = request.headers.get("origin");
  let trustedOrigin: string | null = null;
  if (requestOrigin) {
    try {
      const parsedOrigin = new URL(requestOrigin);
      if (parsedOrigin.host.toLowerCase() === host?.toLowerCase()) {
        trustedOrigin = parsedOrigin.origin;
      } else if (allowedOrigins().has(parsedOrigin.origin)) {
        trustedOrigin = parsedOrigin.origin;
      } else {
        return forbidden("cross-origin request.", null);
      }
    } catch {
      return forbidden("bad origin.", null);
    }
  }

  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none" && !trustedOrigin) {
    return forbidden("cross-site request.", null);
  }

  if (request.method === "OPTIONS") {
    return responseWithCors(new NextResponse(null, { status: 204 }), trustedOrigin);
  }

  const path = request.nextUrl.pathname;
  const accessConfigError = accessConfigurationError();
  if (process.env.NODE_ENV === "production" && accessConfigError) {
    return responseWithCors(
      NextResponse.json({ error: `Backend access is not configured. ${accessConfigError}` }, { status: 503 }),
      trustedOrigin,
    );
  }
  if (!accessConfigError && !PUBLIC_API_PATHS.has(path)) {
    const authorization = request.headers.get("authorization");
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : null;
    if (!verifyAccessToken(token)) {
      return responseWithCors(NextResponse.json({ error: "Unauthorized." }, { status: 401 }), trustedOrigin);
    }
  }

  return responseWithCors(NextResponse.next(), trustedOrigin);
}

export const config = {
  matcher: "/api/:path*",
};
