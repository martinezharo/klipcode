import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";
import {
  buildCollectUrl,
  decodeMovePayload,
  encodeMovePayload,
  MOVE_PARAM,
  parseReturnUrl,
  shouldCollectLegacyData,
  type MovePayload,
} from "@/lib/domainMove";
import { mergeMovePayload } from "@/lib/domainMoveStore";
import { en } from "@/i18n/en";
import type { FolderRecord, SnippetRecord } from "@/lib/types";

const APP = "https://klipcode.4oli.com/app";

function folder(overrides: Partial<FolderRecord> = {}): FolderRecord {
  return {
    id: "folder-1",
    ownerId: null,
    name: "work",
    parentId: null,
    isPinnedAside: false,
    isPinnedHome: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    dirty: false,
    lastSyncedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function snippet(overrides: Partial<SnippetRecord> = {}): SnippetRecord {
  return {
    id: "snippet-1",
    ownerId: null,
    folderId: null,
    title: "deploy",
    code: "pnpm deploy",
    language: "bash",
    isPinnedAside: false,
    isPinnedHome: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    dirty: false,
    lastSyncedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function payload(overrides: Partial<MovePayload> = {}): MovePayload {
  return { folders: [], snippets: [], tombstones: [], storage: {}, ...overrides };
}

describe("domain move URLs", () => {
  it("collects only on the canonical app, once", () => {
    expect(shouldCollectLegacyData(new URL(APP), false)).toBe(true);
    expect(shouldCollectLegacyData(new URL("https://klipcode.4oli.com/es/app"), false)).toBe(true);
    expect(shouldCollectLegacyData(new URL(APP), true)).toBe(false);
    expect(shouldCollectLegacyData(new URL(`${APP}?${MOVE_PARAM}=x`), false)).toBe(false);
    expect(shouldCollectLegacyData(new URL("https://klipcode.4oli.com/"), false)).toBe(false);
    expect(shouldCollectLegacyData(new URL("http://localhost:3000/app"), false)).toBe(false);
  });

  it("round-trips through the legacy page with the nonce", () => {
    const collect = new URL(buildCollectUrl(new URL("https://klipcode.4oli.com/es/app?s=1"), "n1"));

    expect(collect.origin).toBe("https://klipcode.com");
    expect(collect.pathname).toBe("/es/move");
    expect(parseReturnUrl(collect.searchParams.get("to"))?.toString()).toBe(
      "https://klipcode.4oli.com/es/app?s=1&moved=n1",
    );
  });

  it("never returns data to another origin", () => {
    expect(parseReturnUrl("https://evil.example/app")).toBeNull();
    expect(parseReturnUrl("https://klipcode.4oli.com.evil.example/app")).toBeNull();
    expect(parseReturnUrl("javascript:alert(1)")).toBeNull();
    expect(parseReturnUrl(null)).toBeNull();
  });
});

describe("domain move codec", () => {
  it("round-trips a workspace", async () => {
    const data = payload({
      folders: [folder()],
      snippets: [snippet({ code: "console.log('ñ ✓ 🚀')".repeat(200) })],
      storage: { "klipcode:theme": "light" },
    });

    const encoded = await encodeMovePayload(data);
    expect(encoded).toMatch(/^1g\.[A-Za-z0-9_-]+$/);
    expect(await decodeMovePayload(encoded)).toEqual(data);
  });

  it("rejects malformed input without throwing", async () => {
    expect(await decodeMovePayload("")).toBeNull();
    expect(await decodeMovePayload("1g.%%%")).toBeNull();
    expect(await decodeMovePayload("9z.abc")).toBeNull();
  });
});

describe("mergeMovePayload", () => {
  beforeEach(async () => {
    await Promise.all([db.folders.clear(), db.snippets.clear(), db.tombstones.clear()]);
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });
  });

  it("adds new records and keeps the newer edit of shared ones", async () => {
    await db.snippets.bulkPut([
      snippet({ id: "a", title: "newer here", updatedAt: "2026-03-01T00:00:00.000Z" }),
      snippet({ id: "b", title: "older here", updatedAt: "2026-01-05T00:00:00.000Z" }),
    ]);

    await mergeMovePayload(
      payload({
        snippets: [
          snippet({ id: "a", title: "older there", updatedAt: "2026-02-01T00:00:00.000Z" }),
          snippet({ id: "b", title: "newer there", updatedAt: "2026-02-01T00:00:00.000Z" }),
          snippet({ id: "c", title: "only there" }),
        ],
      }),
    );

    const titles = (await db.snippets.orderBy("id").toArray()).map((s) => s.title);
    expect(titles).toEqual(["newer here", "newer there", "only there"]);
  });

  it("replaces untouched welcome content but keeps edited content", async () => {
    const seededAt = "2026-12-05T12:00:00.000Z";
    await db.folders.bulkPut([
      folder({ id: "seed", name: en.seed.folderName, createdAt: seededAt, updatedAt: seededAt }),
      folder({ id: "mine", name: en.seed.folderName }),
    ]);
    await db.snippets.put(
      snippet({
        id: "seed-snippet",
        title: en.seed.snippetName,
        code: en.seed.snippetContent,
        createdAt: seededAt,
        updatedAt: seededAt,
      }),
    );

    await mergeMovePayload(payload({ snippets: [snippet({ id: "moved" })] }));

    expect((await db.folders.toArray()).map((f) => f.id)).toEqual(["mine"]);
    expect((await db.snippets.toArray()).map((s) => s.id)).toEqual(["moved"]);
  });

  it("only fills preferences that are missing here, and only known keys", async () => {
    localStorage.setItem("klipcode:theme", "dark");

    await mergeMovePayload(
      payload({
        storage: {
          "klipcode:theme": "light",
          "klipcode:preferences": "{}",
          "klipcode.offline-account": "user-1",
        },
      }),
    );

    expect(localStorage.getItem("klipcode:theme")).toBe("dark");
    expect(localStorage.getItem("klipcode:preferences")).toBe("{}");
    expect(localStorage.getItem("klipcode.offline-account")).toBeNull();
  });
});
