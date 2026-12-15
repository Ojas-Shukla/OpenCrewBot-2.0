import { listAuditEvents } from "@/lib/server/db";
import { handle } from "@/lib/server/http";
import { redactSensitiveValue } from "@/lib/server/execution-policy";

export async function GET() {
  return handle(async () => ({
    events: (await listAuditEvents()).map((event) => ({ ...event, data: redactSensitiveValue(event.data) })),
  }));
}
