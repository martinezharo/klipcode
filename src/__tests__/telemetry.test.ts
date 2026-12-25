/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  countEvent,
  isContinuingVisit,
  parseSource,
  startVisitState,
  type BrowserState,
  type TelemetryPayload,
} from "@/lib/telemetry";

const DAY1 = Date.UTC(2026, 0, 10, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("parseSource()", () => {
  const own = "klipcode.4oli.com";

  it("prefers utm_source over the referrer", () => {
    expect(parseSource(`https://${own}/?utm_source=Newsletter`, "https://www.google.com/", own)).toBe("newsletter");
  });

  it("uses the referrer host without www.", () => {
    expect(parseSource(`https://${own}/`, "https://www.reddit.com/r/webdev", own)).toBe("reddit.com");
    expect(parseSource(`https://${own}/`, "https://news.ycombinator.com/", own)).toBe("news.ycombinator.com");
  });

  it("gives the package name of an android-app referrer", () => {
    expect(parseSource(`https://${own}/`, "android-app://com.google.android.gm/", own)).toBe("com.google.android.gm");
  });

  it("never counts the app's own host and falls back to direct", () => {
    expect(parseSource(`https://${own}/app`, `https://${own}/`, own)).toBe("direct");
    expect(parseSource(`https://${own}/?utm_source=${own}`, "", own)).toBe("direct");
    expect(parseSource(`https://${own}/`, "", own)).toBe("direct");
    expect(parseSource(`https://${own}/`, "not a url", own)).toBe("direct");
  });

  it("keeps sources to [a-z0-9.-]", () => {
    expect(parseSource(`https://${own}/?utm_source=My%20Blog!`, "", own)).toBe("my-blog");
    expect(parseSource(`https://${own}/?utm_source=spring-2026.promo`, "", own)).toBe("spring-2026.promo");
  });

  it("drops a utm_source that could identify a recipient, falling back to the referrer", () => {
    const referrer = "https://mail.google.com/";
    for (const utm of [
      "jane.doe%40example.com",
      "jane%40",
      "a".repeat(41),
      "u-8f3a9c2e7b41",
      "recipient-550e8400-e29b-41d4-a716-446655440000",
      "abcdef123456",
    ]) {
      expect(parseSource(`https://${own}/?utm_source=${utm}`, referrer, own), utm).toBe("mail.google.com");
      expect(parseSource(`https://${own}/?utm_source=${utm}`, "", own), utm).toBe("direct");
    }
    expect(parseSource(`https://${own}/?utm_source=${"a".repeat(40)}`, "", own)).toHaveLength(40);
    expect(parseSource(`https://${own}/?utm_source=producthunt`, "", own)).toBe("producthunt");
  });
});

describe("visit logic", () => {
  it("continues a visit only within 30 minutes of its latest activity", () => {
    const visit = { source: "direct", start: DAY1, at: DAY1, engaged: false };
    expect(isContinuingVisit(visit, DAY1 + 29 * MINUTE)).toBe(true);
    expect(isContinuingVisit(visit, DAY1 + 30 * MINUTE)).toBe(false);
    expect(isContinuingVisit(null, DAY1)).toBe(false);
  });

  it("starts the first visit ever on day 1", () => {
    expect(startVisitState(null, DAY1)).toEqual({
      state: { first: DAY1, last: DAY1, days: 1, day: "2026-01-10", n: {} },
      sincePrevious: 0,
      returned: false,
      sinceFirst: 0,
    });
  });

  it("rounds minutes since the previous visit up", () => {
    const { state } = startVisitState(null, DAY1);
    expect(startVisitState(state, DAY1 + 31 * MINUTE + 1).sincePrevious).toBe(32);
    expect(startVisitState(state, DAY1 + 40 * MINUTE).sincePrevious).toBe(40);
  });

  it("counts days and returns once per new UTC day", () => {
    const first = startVisitState(null, DAY1).state;
    const sameDay = startVisitState(first, DAY1 + 2 * HOUR);
    expect(sameDay.returned).toBe(false);
    expect(sameDay.state.days).toBe(1);

    const nextDay = startVisitState(sameDay.state, DAY1 + 30 * HOUR + 59 * MINUTE);
    expect(nextDay.returned).toBe(true);
    expect(nextDay.state.days).toBe(2);
    expect(nextDay.state.day).toBe("2026-01-11");
    expect(nextDay.sinceFirst).toBe(30);

    const laterThatDay = startVisitState(nextDay.state, DAY1 + 33 * HOUR);
    expect(laterThatDay.returned).toBe(false);
    expect(laterThatDay.state.days).toBe(2);
  });

  it("counts snippet_created only, capping nth at 10", () => {
    let state: BrowserState = startVisitState(null, DAY1).state;
    expect(countEvent(state, "snippet_copied")).toEqual({ state, nth: 0 });
    const nths: number[] = [];
    for (let i = 0; i < 12; i++) {
      const counted = countEvent(state, "snippet_created");
      state = counted.state;
      nths.push(counted.nth);
    }
    expect(nths).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 10]);
    expect(state.n.snippet_created).toBe(12);
  });
});

describe("browser runtime", () => {
  const sent: TelemetryPayload[] = [];
  // Each reloaded module adds page listeners; remove them so tests stay apart.
  const listeners: [EventTarget, string, EventListenerOrEventListenerObject, AddEventListenerOptions | boolean | undefined][] = [];

  async function load() {
    vi.resetModules();
    return import("@/lib/telemetry");
  }

  beforeEach(() => {
    sent.length = 0;
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.lang = "es";
    vi.useFakeTimers({ now: DAY1, toFake: ["Date", "setTimeout", "clearTimeout"] });
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: (_url: string, body: string) => {
        sent.push(JSON.parse(body));
        return true;
      },
    });
    for (const target of [window, document] as EventTarget[]) {
      const add = target.addEventListener.bind(target);
      vi.spyOn(target, "addEventListener").mockImplementation((type, listener, options) => {
        if (listener) listeners.push([target, type, listener, options]);
        add(type, listener, options);
      });
    }
  });

  afterEach(() => {
    for (const [target, type, listener, options] of listeners.splice(0)) {
      target.removeEventListener(type, listener, options);
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("sends visit once per page and keeps the visit across pages", async () => {
    let telemetry = await load();
    telemetry.startTelemetry();
    telemetry.startTelemetry();
    expect(sent).toEqual([{ e: "visit", s: "direct", l: "es", day: 1, prev: 0 }]);

    // Next page 10 minutes later in the same tab: same visit.
    vi.setSystemTime(DAY1 + 10 * MINUTE);
    telemetry = await load();
    telemetry.startTelemetry();
    expect(sent.filter((p) => p.e === "visit")).toHaveLength(1);

    // A page after 30 idle minutes starts a new visit.
    vi.setSystemTime(DAY1 + 41 * MINUTE);
    telemetry = await load();
    telemetry.startTelemetry();
    expect(sent.at(-1)).toEqual({ e: "visit", s: "direct", l: "es", day: 1, prev: 41 });
  });

  it("sends returned on a new day and nth with product events", async () => {
    let telemetry = await load();
    telemetry.startTelemetry();
    vi.setSystemTime(DAY1 + 25 * HOUR);
    sessionStorage.clear();
    telemetry = await load();
    telemetry.track("snippet_created", { detail: "TypeScript" });
    telemetry.track("snippet_created", { detail: "go" });

    expect(sent.slice(1)).toEqual([
      { e: "visit", s: "direct", l: "es", day: 2, prev: 25 * 60 },
      { e: "returned", s: "direct", l: "es", day: 2, first: 25 },
      { e: "snippet_created", s: "direct", l: "es", day: 2, x: "typescript", n: 1 },
      { e: "snippet_created", s: "direct", l: "es", day: 2, x: "go", n: 2 },
    ]);
  });

  it("sends session once, after a visible minute of the visit with an interaction", async () => {
    const telemetry = await load();
    telemetry.startTelemetry();
    vi.advanceTimersByTime(40_000);
    window.dispatchEvent(new Event("scroll"));
    expect(sent.map((p) => p.e)).toEqual(["visit"]);
    window.dispatchEvent(new Event("pointerdown"));
    window.dispatchEvent(new Event("pagehide"));
    expect(sent.map((p) => p.e)).toEqual(["visit", "engaged", "leave"]);

    // Another stretch of the same visit adds up; hidden time does not.
    vi.advanceTimersByTime(5 * MINUTE);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    vi.advanceTimersByTime(19_000);
    expect(sent.some((p) => p.e === "session")).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(sent.filter((p) => p.e === "session")).toEqual([{ e: "session", s: "direct", l: "es", day: 1 }]);
  });

  it("sends once-per-visit events once", async () => {
    const telemetry = await load();
    telemetry.track("app_opened", { detail: "guest", oncePerVisit: true });
    telemetry.track("app_opened", { detail: "member", oncePerVisit: true });
    expect(sent.filter((p) => p.e === "app_opened")).toEqual([
      { e: "app_opened", s: "direct", l: "es", day: 1, x: "guest" },
    ]);
  });

  it("starts a new visit on activity after 30 idle minutes in a visible tab", async () => {
    const telemetry = await load();
    telemetry.startTelemetry();
    vi.setSystemTime(DAY1 + 5 * MINUTE);
    window.dispatchEvent(new Event("pointerdown"));
    expect(sent.map((p) => p.e)).toEqual(["visit", "engaged", "session"]);

    // Visible but untouched for 30 minutes: the next activity is a new visit,
    // and the old one reports its visible time up to its latest activity.
    vi.setSystemTime(DAY1 + 36 * MINUTE);
    window.dispatchEvent(new Event("pointerdown"));
    expect(sent.slice(3)).toEqual([
      { e: "leave", s: "direct", l: "es", day: 1, sec: 5 * 60 },
      { e: "visit", s: "direct", l: "es", day: 1, prev: 36 },
    ]);

    // Its engagement starts over.
    vi.advanceTimersByTime(30_000);
    expect(sent.at(-1)).toEqual({ e: "engaged", s: "direct", l: "es", day: 1 });
  });

  it("expires visits from the latest activity, not the throttled stored one", async () => {
    const telemetry = await load();
    telemetry.startTelemetry();
    // Within the minute-long write throttle: only memory records it.
    vi.setSystemTime(DAY1 + 45_000);
    window.dispatchEvent(new Event("pointerdown"));
    // 30 min 10 s after the stored activity, but only 29 min 25 s idle.
    vi.setSystemTime(DAY1 + 30 * MINUTE + 10_000);
    window.dispatchEvent(new Event("pointerdown"));
    expect(sent.filter((p) => p.e === "visit")).toHaveLength(1);
  });

  it("starts engagement over when a restored page adopts the tab's newer visit", async () => {
    const telemetry = await load();
    telemetry.startTelemetry();
    vi.setSystemTime(DAY1 + 10_000);
    window.dispatchEvent(new Event("pointerdown"));
    // A minute visible, then the tab moves to another page (a language switch).
    vi.setSystemTime(DAY1 + MINUTE);
    window.dispatchEvent(new Event("pagehide"));

    // That page started a new visit after an idle stretch; Back right away.
    const start = DAY1 + 45 * MINUTE;
    sessionStorage.setItem("klipcode.telemetry.visit", JSON.stringify({ source: "direct", start, at: start, engaged: false }));
    vi.setSystemTime(start + 1000);
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    window.dispatchEvent(new Event("pointerdown"));
    vi.advanceTimersByTime(29_000);
    expect(sent.map((p) => p.e)).toEqual(["visit", "leave"]);

    // Engaged only after 30 s visible in the new visit.
    vi.advanceTimersByTime(1000);
    expect(sent.map((p) => p.e)).toEqual(["visit", "leave", "engaged"]);
  });

  it("does not extend an expired visit when an idle visible tab is hidden", async () => {
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const telemetry = await load();
    telemetry.startTelemetry();

    vi.setSystemTime(DAY1 + 40 * MINUTE);
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    vi.setSystemTime(DAY1 + 45 * MINUTE);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));

    expect(sent).toEqual([
      { e: "visit", s: "direct", l: "es", day: 1, prev: 0 },
      { e: "leave", s: "direct", l: "es", day: 1, sec: 0 },
      { e: "visit", s: "direct", l: "es", day: 1, prev: 45 },
    ]);
  });

  it("picks up the tab's visit when a page is restored from the back/forward cache", async () => {
    const telemetry = await load();
    telemetry.startTelemetry();
    window.dispatchEvent(new Event("pagehide"));
    const restore = () => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

    // Another page of the tab kept the visit going and sent app_opened.
    sessionStorage.setItem(
      "klipcode.telemetry.visit",
      JSON.stringify({ source: "direct", start: DAY1, at: DAY1 + 40 * MINUTE, engaged: true, once: ["app_opened"] }),
    );
    vi.setSystemTime(DAY1 + 45 * MINUTE);
    restore();
    telemetry.track("app_opened", { oncePerVisit: true });
    expect(sent.map((p) => p.e)).toEqual(["visit", "leave"]);

    // Restored again after 30 idle minutes: a new visit.
    window.dispatchEvent(new Event("pagehide"));
    vi.setSystemTime(DAY1 + 80 * MINUTE);
    restore();
    expect(sent.map((p) => p.e)).toEqual(["visit", "leave", "leave", "visit"]);
  });

  it("starts a new visit, with returned on a new day, before an event after 30 idle minutes", async () => {
    const telemetry = await load();
    const starts = vi.fn();
    telemetry.onVisitStart(starts);
    telemetry.track("app_opened", { detail: "guest", oncePerVisit: true });

    vi.setSystemTime(DAY1 + 13 * HOUR);
    telemetry.track("app_opened", { detail: "guest", oncePerVisit: true });
    expect(sent.map((p) => p.e)).toEqual(["visit", "app_opened", "visit", "returned", "app_opened"]);
    expect(sent.at(-2)).toEqual({ e: "returned", s: "direct", l: "es", day: 2, first: 13 });
    expect(starts).toHaveBeenCalledTimes(2);
  });

  it("still sends with day 0 when storage is blocked", async () => {
    const blocked = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const telemetry = await load();
    expect(() => telemetry.startTelemetry()).not.toThrow();
    expect(sent[0]).toMatchObject({ e: "visit", day: 0, prev: 0 });
    blocked.mockRestore();
  });
});
