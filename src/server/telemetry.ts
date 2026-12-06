import { getCloudflareContext } from "@opennextjs/cloudflare";
import { CLIENT_EVENTS, isSafeSource, type TelemetryEvent } from "@/lib/telemetry";
import { readSessionToken } from "./auth";

/**
 * Anonymous product telemetry, server side: one Analytics Engine data point
 * per event, in the layout shared with RANKMAKER (the dashboard reads these
 * exact positions):
 *
 *   indexes: [event]
 *   blobs:   [event, country, device, audience, source, language, subject, detail]
 *   doubles: [1, day, seconds, nth, sincePrevious, sinceFirst]
 *
 * Country, device and audience come from the request; no IP, user agent,
 * cookie or account id is stored. Writing is fire-and-forget and swallows every
 * failure, so telemetry can never break a page, a sign-in or an API request.
 */

export interface TelemetryFields {
  source?: string;
  language?: string;
  subject?: string;
  detail?: string;
  day?: number;
  seconds?: number;
  nth?: number;
  sincePrevious?: number;
  sinceFirst?: number;
}

export type Device = "mobile" | "tablet" | "desktop";

/** Classify a user agent; the user agent itself is never stored. */
export function classifyDevice(userAgent: string | null): Device {
  const ua = userAgent ?? "";
  if (/ipad|tablet|kindle|silk|playbook/i.test(ua) || (/android/i.test(ua) && !/mobile/i.test(ua))) {
    return "tablet";
  }
  if (/mobi|iphone|ipod|android|blackberry|iemobile|windows phone|opera mini/i.test(ua)) return "mobile";
  return "desktop";
}

function requestCountry(request: Request, cf: { country?: unknown } | undefined): string {
  const country = cf?.country ?? (request as { cf?: { country?: unknown } }).cf?.country;
  return typeof country === "string" && /^[A-Z0-9]{2}$/.test(country) ? country : "XX";
}

/** Write one data point. Never throws and never awaits. */
export function recordTelemetry(request: Request, event: TelemetryEvent, fields: TelemetryFields = {}) {
  try {
    const { env, cf } = getCloudflareContext();
    env.TELEMETRY?.writeDataPoint({
      indexes: [event],
      blobs: [
        event,
        requestCountry(request, cf),
        classifyDevice(request.headers.get("user-agent")),
        readSessionToken(request) ? "member" : "guest",
        fields.source ?? "",
        fields.language ?? "",
        fields.subject ?? "",
        fields.detail ?? "",
      ],
      doubles: [
        1,
        fields.day ?? 0,
        fields.seconds ?? 0,
        fields.nth ?? 0,
        fields.sincePrevious ?? 0,
        fields.sinceFirst ?? 0,
      ],
    });
  } catch {
    // Telemetry never breaks the request.
  }
}

/* ── POST /api/t body ───────────────────────────────────────────────────── */

export const MAX_TELEMETRY_BODY_BYTES = 1024;
const MAX_NUMBER = 100_000;
const CLIENT_EVENT_SET: ReadonlySet<string> = new Set(CLIENT_EVENTS);
const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,4})?$/;
const TOKEN = /^[a-z0-9._-]{0,64}$/;

/** A whole number in 0..100000; anything else becomes 0. */
function clampNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(MAX_NUMBER, Math.max(0, Math.floor(value)));
}

/** A trimmed (optionally lowercased) string matching `pattern`; "" when absent, null when invalid. */
function readString(value: unknown, pattern: Pick<RegExp, "test">, lowercase: boolean): string | null {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") return null;
  const text = lowercase ? value.trim().toLowerCase() : value.trim();
  return pattern.test(text) ? text : null;
}

/**
 * Validate a client body: the event must be on the client list and every
 * string present must be valid, otherwise nothing is written (`null`).
 * Numbers are clamped instead.
 */
export function parseTelemetryBody(body: unknown): { event: TelemetryEvent; fields: TelemetryFields } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.e !== "string" || !CLIENT_EVENT_SET.has(b.e)) return null;

  const source = readString(b.s, { test: isSafeSource }, true);
  const language = readString(b.l, LANGUAGE, false);
  const subject = readString(b.j, TOKEN, true);
  const detail = readString(b.x, TOKEN, true);
  if (source === null || language === null || subject === null || detail === null) return null;

  return {
    event: b.e as TelemetryEvent,
    fields: {
      source,
      language,
      subject,
      detail,
      day: clampNumber(b.day),
      seconds: clampNumber(b.sec),
      nth: clampNumber(b.n),
      sincePrevious: clampNumber(b.prev),
      sinceFirst: clampNumber(b.first),
    },
  };
}
