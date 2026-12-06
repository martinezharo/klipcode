import { db } from "@/lib/db";
import {
  MOVE_COOKIE,
  MOVE_DONE,
  MOVE_FRAGMENT_KEY,
  MOVE_PARAM,
  moveCookieOptions,
  type MovePayload,
} from "@/lib/domainMove";
import { PREFERENCES_STORAGE_KEY } from "@/lib/preferences";
import { isPristineSeedFolder, isPristineSeedSnippet, SEEDED_KEY } from "@/lib/seed";
import { LEGACY_ADOPTION_KEY } from "@/lib/sync";
import { THEME_STORAGE_KEY } from "@/lib/theme";
import type { FolderRecord, SnippetRecord, TombstoneRecord } from "@/lib/types";

/**
 * The browser side of the domain move (see `@/lib/domainMove`): reading this
 * browser's workspace on the legacy origin, carrying it in the URL, and
 * merging it in on the canonical one.
 */

/**
 * localStorage keys that travel. The adoption flag must, or the first sign-in
 * on the new domain could claim records the old domain had already settled. A
 * session can't travel, so the offline-account hint stays behind.
 */
const CARRIED_STORAGE_KEYS = [
  THEME_STORAGE_KEY,
  PREFERENCES_STORAGE_KEY,
  SEEDED_KEY,
  LEGACY_ADOPTION_KEY,
];

export async function collectMovePayload(): Promise<MovePayload> {
  const [folders, snippets, tombstones] = await Promise.all([
    db.folders.toArray(),
    db.snippets.toArray(),
    db.tombstones.toArray(),
  ]);

  const storage: Record<string, string> = {};
  for (const key of CARRIED_STORAGE_KEYS) {
    const value = localStorage.getItem(key);
    if (value !== null) storage[key] = value;
  }

  return { folders, snippets, tombstones, storage };
}

/**
 * Merge a moved workspace into this one without losing anything on either
 * side: a record new here is added, one that exists on both keeps the newer
 * edit, and stored preferences only fill gaps. Welcome content seeded here
 * before the move is dropped, since the moved workspace replaces it.
 */
export async function mergeMovePayload(payload: MovePayload): Promise<void> {
  await db.transaction("rw", [db.folders, db.snippets, db.tombstones], async () => {
    if (payload.folders.length > 0 || payload.snippets.length > 0) {
      const [folders, snippets] = await Promise.all([db.folders.toArray(), db.snippets.toArray()]);
      await db.folders.bulkDelete(folders.filter(isPristineSeedFolder).map((folder) => folder.id));
      await db.snippets.bulkDelete(snippets.filter(isPristineSeedSnippet).map((snippet) => snippet.id));
    }

    const ids = (records: { id: string }[]) => records.map((record) => record.id);
    await db.folders.bulkPut(
      keepNewer(payload.folders, await db.folders.bulkGet(ids(payload.folders))),
    );
    await db.snippets.bulkPut(
      keepNewer(payload.snippets, await db.snippets.bulkGet(ids(payload.snippets))),
    );

    const tombstones = await db.tombstones.bulkGet(payload.tombstones.map((t) => t.id));
    await db.tombstones.bulkAdd(payload.tombstones.filter((_, i) => !tombstones[i]));
  });

  for (const [key, value] of Object.entries(payload.storage)) {
    if (CARRIED_STORAGE_KEYS.includes(key) && localStorage.getItem(key) === null) {
      localStorage.setItem(key, value);
    }
  }
}

function keepNewer<T extends { updatedAt: string }>(incoming: T[], existing: (T | undefined)[]): T[] {
  return incoming.filter((record, i) => {
    const current = existing[i];
    return !current || record.updatedAt > current.updatedAt;
  });
}

let consumed: Promise<void> | null = null;

/**
 * Apply a workspace the legacy origin sent back, if this page load carries
 * one. Runs once per page and before the first workspace read, so moved
 * snippets paint immediately and welcome content isn't seeded over them.
 */
export function consumeMovedWorkspace(): Promise<void> {
  consumed ??= consume();
  return consumed;
}

async function consume(): Promise<void> {
  if (typeof window === "undefined") return;

  const url = new URL(window.location.href);
  const nonce = url.searchParams.get(MOVE_PARAM);
  if (nonce === null) return;

  const encoded = new URLSearchParams(url.hash.slice(1)).get(MOVE_FRAGMENT_KEY);
  url.searchParams.delete(MOVE_PARAM);
  url.hash = "";
  window.history.replaceState(window.history.state, "", url);

  // Only the move this browser started is accepted: a crafted link can't plant
  // snippets in someone's workspace without the nonce in their cookie.
  if (nonce === MOVE_DONE || readCookie(MOVE_COOKIE) !== nonce) return;

  try {
    const payload = encoded ? await decodeMovePayload(encoded) : null;
    if (payload) await mergeMovePayload(payload);
  } catch (error) {
    // The data is still on the legacy origin; the app must start regardless.
    console.error("Failed to import the workspace from the previous domain", error);
  }

  writeCookie(MOVE_COOKIE, MOVE_DONE);
}

function readCookie(name: string): string | null {
  for (const part of document.cookie.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return null;
}

function writeCookie(name: string, value: string): void {
  const { path, maxAge, sameSite, secure } = moveCookieOptions;
  document.cookie = `${name}=${encodeURIComponent(value)}; path=${path}; max-age=${maxAge}; samesite=${sameSite}${secure ? "; secure" : ""}`;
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
