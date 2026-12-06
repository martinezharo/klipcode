import { siteUrl } from "@/lib/site";
import type { FolderRecord, SnippetRecord, TombstoneRecord } from "@/lib/types";

/**
 * Carrying a browser's local workspace from KlipCode's previous domain to the
 * canonical one. Storage belongs to an origin, so the snippets a guest saved on
 * klipcode.com stay there unless something moves them. See
 * docs/domain-move.md for the flow and the switch-off checklist.
 *
 * This module is pure (no IndexedDB), so the middleware can import it too.
 */

/** Where KlipCode lived before klipcode.4oli.com. */
export const LEGACY_ORIGIN = "https://klipcode.com";

/**
 * Set on the canonical host the first time a browser opens the app. While it
 * holds a nonce the move is in flight; `MOVE_DONE` once it has been applied.
 * Any value means the browser is never sent to collect its data again.
 */
export const MOVE_COOKIE = "klipcode-move";
export const MOVE_DONE = "done";
/** Query parameter carrying the nonce back; also stops a redirect loop when cookies are blocked. */
export const MOVE_PARAM = "moved";
/** Fragment key carrying the payload. A fragment never reaches a server or a log. */
export const MOVE_FRAGMENT_KEY = "klipcode-move";
/** Firefox caps URLs at 1 MiB; leave room for the rest of the URL. */
export const MAX_MOVE_URL_LENGTH = 1_000_000;

const APP_PATHS = new Set(["/app", "/es/app"]);
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // 1 year

export const moveCookieOptions = {
  path: "/",
  maxAge: COOKIE_MAX_AGE,
  sameSite: "lax",
  secure: true,
} as const;

export interface MovePayload {
  folders: FolderRecord[];
  snippets: SnippetRecord[];
  tombstones: TombstoneRecord[];
  /** Device-local preferences, by localStorage key. */
  storage: Record<string, string>;
}

export function canonicalOrigin(): string {
  return new URL(siteUrl).origin;
}

/** Whether the canonical app should first collect this browser's data from the legacy origin. */
export function shouldCollectLegacyData(url: URL, hasMoveCookie: boolean): boolean {
  return (
    url.origin === canonicalOrigin() &&
    APP_PATHS.has(url.pathname) &&
    !hasMoveCookie &&
    !url.searchParams.has(MOVE_PARAM)
  );
}

/** The legacy page that reads this browser's data, then returns to `returnTo` with it. */
export function buildCollectUrl(returnTo: URL, nonce: string): string {
  const back = new URL(returnTo);
  back.searchParams.set(MOVE_PARAM, nonce);

  // Same locale on both sides, so the legacy host doesn't add a locale hop.
  const path = back.pathname.startsWith("/es/") ? "/es/move" : "/move";
  const collect = new URL(path, LEGACY_ORIGIN);
  collect.searchParams.set("to", back.toString());
  return collect.toString();
}

/**
 * The return URL the legacy page may send data to. Anything outside the
 * canonical origin is rejected: otherwise a crafted link could make the legacy
 * page hand a visitor's snippets to another site.
 */
export function parseReturnUrl(to: string | null): URL | null {
  if (!to) return null;

  try {
    const url = new URL(to);
    return url.origin === canonicalOrigin() ? url : null;
  } catch {
    return null;
  }
}

export function isEmptyPayload(payload: MovePayload): boolean {
  return (
    payload.folders.length === 0 &&
    payload.snippets.length === 0 &&
    payload.tombstones.length === 0 &&
    Object.keys(payload.storage).length === 0
  );
}

// ── Codec ────────────────────────────────────────────────────────────────────
// "1g.<base64url>" holds gzipped JSON; "1r.<base64url>" plain JSON, for
// browsers without CompressionStream.

export async function encodeMovePayload(payload: MovePayload): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(payload));

  if (typeof CompressionStream === "function") {
    return `1g.${toBase64Url(await pipe(json, new CompressionStream("gzip")))}`;
  }

  return `1r.${toBase64Url(json)}`;
}

/** Decodes a payload, or returns null when it is malformed. Never throws. */
export async function decodeMovePayload(encoded: string): Promise<MovePayload | null> {
  try {
    const [format, data] = encoded.split(".", 2);
    let bytes = fromBase64Url(data ?? "");
    if (format === "1g") {
      bytes = await pipe(bytes, new DecompressionStream("gzip"));
    } else if (format !== "1r") {
      return null;
    }

    return sanitizePayload(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}

async function pipe(
  bytes: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const output = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(output).arrayBuffer());
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records<T>(value: unknown, isValid: (item: Record<string, unknown>) => boolean): T[] {
  return Array.isArray(value) ? (value.filter((item) => isObject(item) && isValid(item)) as T[]) : [];
}

const hasIdAndUpdatedAt = (item: Record<string, unknown>) =>
  typeof item.id === "string" && typeof item.updatedAt === "string";

function sanitizePayload(value: unknown): MovePayload | null {
  if (!isObject(value)) return null;

  const storage: Record<string, string> = {};
  if (isObject(value.storage)) {
    for (const [key, item] of Object.entries(value.storage)) {
      if (typeof item === "string") storage[key] = item;
    }
  }

  return {
    folders: records<FolderRecord>(value.folders, hasIdAndUpdatedAt),
    snippets: records<SnippetRecord>(value.snippets, hasIdAndUpdatedAt),
    tombstones: records<TombstoneRecord>(
      value.tombstones,
      (item) => typeof item.id === "string" && typeof item.ownerId === "string",
    ),
    storage,
  };
}
