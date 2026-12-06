import { beforeEach, describe, expect, it, vi } from "vitest";

const writeDataPoint = vi.fn();
let cf: { country?: string } | undefined;

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: { TELEMETRY: { writeDataPoint } }, cf }),
}));

const { POST } = await import("@/app/api/t/route");
const { classifyDevice, recordTelemetry } = await import("@/server/telemetry");

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148";
const IPAD = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)";
const ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15";

function post(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new Request("https://klipcode.test/api/t", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { origin: "https://klipcode.test", ...headers },
    }),
  );
}

beforeEach(() => {
  writeDataPoint.mockReset();
  cf = { country: "ES" };
});

describe("POST /api/t", () => {
  it("writes the exact blob and double order", async () => {
    const response = await post(
      { e: "snippet_created", s: "google.com", l: "pt-BR", x: "TypeScript", j: "", day: 3, sec: 0, n: 2, prev: 0, first: 0 },
      { "user-agent": IPHONE, cookie: "__Host-klipcode.session=abc" },
    );

    expect(response.status).toBe(204);
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ["snippet_created"],
      blobs: ["snippet_created", "ES", "mobile", "member", "google.com", "pt-BR", "", "typescript"],
      doubles: [1, 3, 0, 2, 0, 0],
    });
  });

  it("maps every number to its double position", async () => {
    await post({ e: "visit", s: "direct", l: "en", day: 1, sec: 2, n: 3, prev: 4, first: 5 });
    expect(writeDataPoint.mock.calls[0][0].doubles).toEqual([1, 1, 2, 3, 4, 5]);
  });

  it("drops unknown and server-only events", async () => {
    for (const e of ["purchase", "signup", "signin", "", 42]) {
      expect((await post({ e, s: "direct", l: "en", day: 1 })).status).toBe(204);
    }
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("clamps numbers to whole numbers in 0..100000", async () => {
    await post({ e: "leave", s: "direct", l: "en", day: -4, sec: 2.9, n: 1e9, prev: "7", first: Number.NaN });
    expect(writeDataPoint.mock.calls[0][0].doubles).toEqual([1, 0, 2, 100000, 0, 0]);
  });

  it("rejects invalid strings without writing", async () => {
    const bad = [
      { s: "google com" },
      { s: "x".repeat(65) },
      { l: "english" },
      { l: "en_US" },
      { x: "<script>" },
      { j: "a b" },
      { x: 7 },
    ];
    for (const fields of bad) await post({ e: "visit", s: "direct", l: "en", day: 1, ...fields });
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("writes nothing for cross-origin requests", async () => {
    const visit = { e: "visit", s: "direct", l: "en", day: 1 };
    expect((await post(visit, { origin: "https://evil.example" })).status).toBe(204);
    expect((await post(visit, { origin: "" })).status).toBe(204);
    expect((await post(visit, { origin: "", "sec-fetch-site": "cross-site" })).status).toBe(204);
    expect(writeDataPoint).not.toHaveBeenCalled();

    // A browser that leaves Origin out still marks its own requests.
    await post(visit, { origin: "", "sec-fetch-site": "same-origin" });
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
  });

  it("rejects sources that could identify a recipient", async () => {
    for (const s of ["jane@example.com", "a".repeat(41), "u-8f3a9c2e7b41", "abcdef123456"]) {
      await post({ e: "visit", s, l: "en", day: 1 });
    }
    expect(writeDataPoint).not.toHaveBeenCalled();
    await post({ e: "visit", s: "spring-2026.promo", l: "en", day: 1 });
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
  });

  it("trims and lowercases source, subject and detail", async () => {
    await post({ e: "snippet_copied", s: " Google.COM ", l: " es ", x: " Python ", day: 1 });
    const { blobs } = writeDataPoint.mock.calls[0][0];
    expect(blobs.slice(4)).toEqual(["google.com", "es", "", "python"]);
  });

  it("answers 204 and writes nothing for unreadable or oversized bodies", async () => {
    expect((await post("not json")).status).toBe(204);
    expect((await post("[]")).status).toBe(204);
    expect((await post({ e: "visit", s: "direct", l: "en", x: "a".repeat(2000) })).status).toBe(204);
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("falls back to XX and guest", async () => {
    cf = undefined;
    await post({ e: "visit", s: "direct", l: "en", day: 1 }, { "user-agent": MAC });
    expect(writeDataPoint.mock.calls[0][0].blobs.slice(1, 4)).toEqual(["XX", "desktop", "guest"]);
  });

  it("never throws when the dataset fails", async () => {
    writeDataPoint.mockImplementation(() => {
      throw new Error("down");
    });
    expect((await post({ e: "visit", s: "direct", l: "en", day: 1 })).status).toBe(204);
    expect(() => recordTelemetry(new Request("https://klipcode.test"), "signup", { detail: "github" })).not.toThrow();
  });
});

describe("classifyDevice()", () => {
  it("tells phones, tablets and desktops apart", () => {
    expect(classifyDevice(IPHONE)).toBe("mobile");
    expect(classifyDevice(IPAD)).toBe("tablet");
    expect(classifyDevice(ANDROID_TABLET)).toBe("tablet");
    expect(classifyDevice(MAC)).toBe("desktop");
    expect(classifyDevice(null)).toBe("desktop");
  });
});
