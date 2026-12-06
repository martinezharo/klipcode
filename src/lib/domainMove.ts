import { siteUrl } from "@/lib/site";
import type { FolderRecord, SnippetRecord, TombstoneRecord } from "@/lib/types";

/**
 * Carrying a browser's local workspace from KlipCode's previous domain to the
 * canonical one. Storage belongs to an origin, so the snippets a guest saved on
 * klipcode.com stay there unless something moves them. See
 * docs/domain-move.md for the flow and the switch-off checklist.
 *
 * URLs and constants only: the middleware runs on the Edge runtime, so the
 * codec and the IndexedDB side live in `@/lib/domainMoveClient`.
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
