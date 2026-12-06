import { readBodyWithinLimit } from "@/lib/requestBody";
import { MAX_TELEMETRY_BODY_BYTES, parseTelemetryBody, recordTelemetry } from "@/server/telemetry";

/**
 * Anonymous product telemetry beacon. Always answers 204: a body it cannot
 * read or validate is dropped silently, and nothing here can fail the page.
 */
export async function POST(request: Request) {
  try {
    const body = await readBodyWithinLimit(request, MAX_TELEMETRY_BODY_BYTES);
    if (!body.tooLarge) {
      const point = parseTelemetryBody(JSON.parse(new TextDecoder().decode(body.bytes)));
      if (point) recordTelemetry(request, point.event, point.fields);
    }
  } catch {
    // Unreadable body: nothing is written.
  }
  return new Response(null, { status: 204 });
}
