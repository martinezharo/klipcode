/** @vitest-environment jsdom */

import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTrackOncePerVisit } from "@/hooks/useTrackOncePerVisit";
import type { TelemetryPayload } from "@/lib/telemetry";

const DAY1 = Date.UTC(2026, 0, 10, 12, 0, 0);
const MINUTE = 60_000;

function App({ ready, signedIn }: { ready: boolean; signedIn: boolean }) {
  useTrackOncePerVisit("app_opened", signedIn ? "member" : "guest", ready);
  return null;
}

describe("useTrackOncePerVisit()", () => {
  const sent: TelemetryPayload[] = [];
  const opened = () => sent.filter((p) => p.e === "app_opened").map((p) => p.x);

  beforeEach(() => {
    vi.useFakeTimers({ now: DAY1, toFake: ["Date", "setTimeout", "clearTimeout"] });
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: (_url: string, body: string) => {
        sent.push(JSON.parse(body));
        return true;
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("sends app_opened once per visit while the app stays mounted", () => {
    const { rerender, unmount } = render(<App ready={false} signedIn={false} />);
    expect(opened()).toEqual([]);

    rerender(<App ready signedIn={false} />);
    rerender(<App ready signedIn />);
    expect(opened()).toEqual(["guest"]);

    // The app stays open, idle for 30 minutes: the next activity starts a new
    // visit, which is one more app open.
    vi.setSystemTime(DAY1 + 31 * MINUTE);
    window.dispatchEvent(new Event("pointerdown"));
    window.dispatchEvent(new Event("keydown"));
    expect(sent.filter((p) => p.e === "visit")).toHaveLength(2);
    expect(opened()).toEqual(["guest", "member"]);

    // Unmounted, a new visit no longer counts as an app open.
    unmount();
    vi.setSystemTime(DAY1 + 62 * MINUTE);
    window.dispatchEvent(new Event("pointerdown"));
    expect(sent.filter((p) => p.e === "visit")).toHaveLength(3);
    expect(opened()).toEqual(["guest", "member"]);
  });
});
