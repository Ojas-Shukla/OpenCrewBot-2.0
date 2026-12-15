import { db } from "@/lib/server/db";

export async function GET() {
  try {
    await (await db()).execute("SELECT 1");
    return Response.json({ status: "ok" });
  } catch (error) {
    console.error("[health] Database check failed.", error);
    return Response.json({ status: "unavailable" }, { status: 503 });
  }
}
