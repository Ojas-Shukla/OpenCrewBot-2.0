import { accessConfigurationError, issueAccessToken } from "@/lib/server/access";

const noStore = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
  const configurationError = accessConfigurationError();
  if (configurationError) {
    return Response.json({ error: `Access login is unavailable. ${configurationError}` }, { status: 503, headers: noStore });
  }

  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return Response.json({ error: "Expected a JSON body." }, { status: 400, headers: noStore });
  }

  const password = input && typeof input === "object" && "password" in input && typeof input.password === "string"
    ? input.password
    : "";
  const token = issueAccessToken(password);
  if (!token) return Response.json({ error: "Incorrect password." }, { status: 401, headers: noStore });

  return Response.json({ token }, { headers: noStore });
}
