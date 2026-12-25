/**
 * Anonymous product telemetry, browser side.
 *
 * Nothing here identifies a person or a browser: each browser keeps a few
 * counts in its own storage (when it first came, how many days it visited, how
 * many snippets it made) and sends them with its events, so new and returning
 * visitors can be told apart without an id. Every event is one Analytics Engine
 * data point written by `POST /api/t` (see src/server/telemetry.ts for the
 * layout the dashboard reads).
 *
 * Telemetry must never break the page: every storage access and send is
 * best-effort and swallows its failures.
 */

/** Events every app sends about visits. */
export const VISIT_EVENTS = ["visit", "returned", "engaged", "session", "leave"] as const;

/** KlipCode's product events. `signup`/`signin` are written by the server only. */
export const PRODUCT_EVENTS = [
  "app_opened",
  "snippet_created",
  "snippet_copied",
  "folder_created",
  "ai_title",
] as const;

export const SERVER_EVENTS = ["signup", "signin"] as const;

/** What the browser may send to `/api/t`. */
export const CLIENT_EVENTS = [...VISIT_EVENTS, ...PRODUCT_EVENTS] as const;

export type ClientEvent = (typeof CLIENT_EVENTS)[number];
export type ProductEvent = (typeof PRODUCT_EVENTS)[number];
export type TelemetryEvent = ClientEvent | (typeof SERVER_EVENTS)[number];

/** The body of `POST /api/t`. Short keys keep beacons small. */
export interface TelemetryPayload {
  e: ClientEvent;
  /** source */
  s: string;
  /** page language */
  l: string;
  /** detail */
  x?: string;
  /** subject */
  j?: string;
  day: number;
  sec?: number;
  n?: number;
  prev?: number;
  first?: number;
}

export const TELEMETRY_ENDPOINT = "/api/t";
const STATE_KEY = "klipcode.telemetry";
const VISIT_KEY = "klipcode.telemetry.visit";
export const VISIT_IDLE_MS = 30 * 60_000;
const ENGAGED_AFTER_MS = 30_000;
/** Visible time over the whole visit; what the dashboard counts as a session. */
const SESSION_AFTER_MS = 60_000;
/** Activity refreshes the visit at most this often. */
const ACTIVITY_THROTTLE_MS = 60_000;
/** Core events that report how many of them this browser has sent. */
const COUNTED_EVENTS: ReadonlySet<string> = new Set<ProductEvent>(["snippet_created"]);
export const NTH_CAP = 10;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** `localStorage[klipcode.telemetry]` */
export interface BrowserState {
  /** When this browser's first visit started (ms). */
  first: number;
  /** When its latest visit started (ms). */
  last: number;
  /** Different UTC days it has visited, today included. */
  days: number;
  /** UTC day (YYYY-MM-DD) of the latest visit. */
  day: string;
  /** How many of each counted event it has sent. */
  n: Record<string, number>;
}

/** `sessionStorage[klipcode.telemetry.visit]` */
export interface VisitState {
  source: string;
  /** When the visit started (ms); tells one visit from another. */
  start: number;
  /** Latest activity (ms); decides whether the next page starts a new visit. */
  at: number;
  engaged: boolean;
  /** The `session` event was sent. */
  session?: boolean;
  /** Somebody clicked, tapped, typed or scrolled by hand. */
  acted?: boolean;
  /** Visible time (ms) on the visit's earlier pages and stretches. */
  seen?: number;
  /** Once-per-visit events already sent. */
  once?: string[];
}

/* ── Pure logic (unit tested) ───────────────────────────────────────────── */

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Lowercase, keep only `allowed` characters (others collapse to "-"), ≤ 64. */
export function cleanToken(value: string, allowed: RegExp = /[^a-z0-9._-]+/g): string {
  return value
    .trim()
    .toLowerCase()
    .replace(allowed, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

function cleanHost(host: string): string {
  return cleanToken(host.replace(/^www\./i, ""), /[^a-z0-9.-]+/g);
}

export const MAX_SOURCE_LENGTH = 40;

/**
 * Whether a cleaned source looks like a site or campaign name rather than a
 * personalised identifier (an email, a recipient token): at most 40 of
 * [a-z0-9.-], and no run of 12+ letters and digits that contains a digit.
 * The browser and the server apply the same rule.
 */
export function isSafeSource(source: string): boolean {
  return (
    /^[a-z0-9.-]+$/.test(source) &&
    source.length <= MAX_SOURCE_LENGTH &&
    !(source.match(/[a-z0-9]{12,}/g) ?? []).some((run) => /\d/.test(run))
  );
}

/**
 * Where a visit came from: the landing URL's `utm_source`, else the referrer's
 * host without `www.` (an `android-app://` referrer gives the package name),
 * else `direct`. The app's own host is never a source, and neither is anything
 * that could identify a recipient (see {@link isSafeSource}).
 */
export function parseSource(href: string, referrer: string, ownHost: string): string {
  const own = cleanHost(ownHost);
  const pick = (candidate: string) => (candidate !== own && isSafeSource(candidate) ? candidate : "");
  try {
    const utm = new URL(href).searchParams.get("utm_source");
    const source = utm && !utm.includes("@") ? pick(cleanHost(utm)) : "";
    if (source) return source;
  } catch {
    // Unparseable landing URL: fall through to the referrer.
  }
  try {
    const source = referrer ? pick(cleanHost(new URL(referrer).hostname)) : "";
    if (source) return source;
  } catch {
    // Unparseable referrer: counts as direct.
  }
  return "direct";
}

/** A visit continues while its latest activity is under 30 minutes old. */
export function isContinuingVisit(visit: VisitState | null, now: number): boolean {
  return !!visit && now >= visit.at && now - visit.at < VISIT_IDLE_MS;
}

export interface VisitStart {
  state: BrowserState;
  /** Whole minutes since the previous visit started, rounded up; 0 on the first. */
  sincePrevious: number;
  /** First visit of a new UTC day, from the second day on. */
  returned: boolean;
  /** Whole hours since the first visit, rounded down. */
  sinceFirst: number;
}

/** Advance the browser's counts for a visit starting at `now`. */
export function startVisitState(state: BrowserState | null, now: number): VisitStart {
  const today = utcDay(now);
  if (!state) {
    return {
      state: { first: now, last: now, days: 1, day: today, n: {} },
      sincePrevious: 0,
      returned: false,
      sinceFirst: 0,
    };
  }
  const returned = today > state.day;
  return {
    state: { ...state, last: now, day: returned ? today : state.day, days: state.days + (returned ? 1 : 0) },
    sincePrevious: Math.max(0, Math.ceil((now - state.last) / MINUTE_MS)),
    returned,
    sinceFirst: Math.max(0, Math.floor((now - state.first) / HOUR_MS)),
  };
}

/** Count `event` when it is one of the counted core events; nth is capped at 10. */
export function countEvent(state: BrowserState, event: string): { state: BrowserState; nth: number } {
  if (!COUNTED_EVENTS.has(event)) return { state, nth: 0 };
  const count = (state.n[event] ?? 0) + 1;
  return { state: { ...state, n: { ...state.n, [event]: count } }, nth: Math.min(count, NTH_CAP) };
}

function isBrowserState(value: unknown): value is BrowserState {
  const v = value as BrowserState | null;
  return (
    !!v &&
    typeof v.first === "number" &&
    typeof v.last === "number" &&
    typeof v.days === "number" &&
    typeof v.day === "string" &&
    !!v.n &&
    typeof v.n === "object"
  );
}

function isVisitState(value: unknown): value is VisitState {
  const v = value as VisitState | null;
  return !!v && typeof v.source === "string" && typeof v.start === "number" && typeof v.at === "number";
}

/* ── Browser runtime ────────────────────────────────────────────────────── */

type StorageKind = "localStorage" | "sessionStorage";

/** The storage, or null when the browser blocks it. */
function storage(kind: StorageKind): Storage | null {
  try {
    return window[kind] ?? null;
  } catch {
    return null;
  }
}

function readJson(kind: StorageKind, key: string): unknown {
  try {
    const raw = storage(kind)?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(kind: StorageKind, key: string, value: unknown) {
  try {
    storage(kind)?.setItem(key, JSON.stringify(value));
  } catch {
    // Full or blocked storage only loses the counts.
  }
}

function readState(): BrowserState | null {
  const value = readJson("localStorage", STATE_KEY);
  return isBrowserState(value) ? value : null;
}

function writeState(state: BrowserState) {
  writeJson("localStorage", STATE_KEY, state);
}

let started = false;
/**
 * This page's copy of the visit. Its `at` is always the latest activity; only
 * the sessionStorage copy is throttled. Kept in memory when storage is blocked.
 */
let visit: VisitState | null = null;
/** When `at` was last written to sessionStorage. */
let lastActivitySaved = 0;
const visitStartListeners = new Set<() => void>();
/** Starts a new visit when this page's one has been idle for 30 minutes; set by `watchPage`. */
let renewIdleVisit: (now: number) => void = () => {};

/**
 * Call `listener` whenever this page starts another visit (after an idle or
 * background stretch of 30 minutes), so once-per-visit events can be re-sent.
 * Returns the unsubscribe function.
 */
export function onVisitStart(listener: () => void): () => void {
  visitStartListeners.add(listener);
  return () => {
    visitStartListeners.delete(listener);
  };
}

function saveVisit(next: VisitState) {
  visit = next;
  lastActivitySaved = next.at;
  writeJson("sessionStorage", VISIT_KEY, next);
}

/** Record activity now; the stored copy is refreshed at most once a minute unless `force`. */
function touchVisit(now: number, force = false) {
  if (!visit) return;
  visit = { ...visit, at: Math.max(visit.at, now) };
  if (force || now - lastActivitySaved >= ACTIVITY_THROTTLE_MS) saveVisit(visit);
}

function send(payload: TelemetryPayload) {
  try {
    const body = JSON.stringify(payload);
    if (navigator.sendBeacon?.(TELEMETRY_ENDPOINT, body)) return;
    void fetch(TELEMETRY_ENDPOINT, { method: "POST", body, keepalive: true }).catch(() => {});
  } catch {
    // Telemetry never reaches the page.
  }
}

function payload(e: ClientEvent, fields: Partial<TelemetryPayload> = {}): TelemetryPayload {
  return {
    e,
    s: visit?.source ?? "direct",
    l: document.documentElement.lang || "",
    day: readState()?.days ?? 0,
    ...fields,
  };
}

/** Start a new visit: count it and send `visit` (and `returned` on a new day). */
function beginVisit(now: number, source: string) {
  saveVisit({ source, start: now, at: now, engaged: false });
  // With storage blocked this reads as a first visit and the write is lost, so
  // the visit still goes out, with day 0 and sincePrevious 0.
  const start = startVisitState(readState(), now);
  writeState(start.state);
  send(payload("visit", { prev: start.sincePrevious }));
  if (start.returned) send(payload("returned", { first: start.sinceFirst }));
  for (const listener of visitStartListeners) guard(listener)();
}

/**
 * Start telemetry for this page, once (React strict mode and every caller of
 * {@link track} may call it again). Continues the tab's visit when its latest
 * activity is under 30 minutes old, otherwise starts a new one; then watches
 * for engagement and reports visible time when the page is hidden.
 */
export function startTelemetry() {
  // Automated browsers are not visitors.
  if (started || typeof window === "undefined" || navigator.webdriver) return;
  started = true;
  try {
    const now = Date.now();
    const stored = readJson("sessionStorage", VISIT_KEY);
    const previous = isVisitState(stored) ? stored : null;
    if (isContinuingVisit(previous, now)) {
      saveVisit({ ...previous!, at: now });
    } else {
      beginVisit(now, parseSource(location.href, document.referrer, location.hostname));
    }
    watchPage();
  } catch {
    // Telemetry never reaches the page.
  }
}

function watchPage() {
  // Start of the current visible stretch (0 while hidden); each `leave` reports
  // one stretch, so it is always "visible time since last reported".
  let visibleSince = document.visibilityState === "visible" ? Date.now() : 0;
  // Visible time of this page in this visit before the current stretch.
  let earlierVisibleMs = 0;
  let interacted = false;
  let engagedTimer: ReturnType<typeof setTimeout> | undefined;
  let sessionTimer: ReturnType<typeof setTimeout> | undefined;

  const stretchMs = () => (visibleSince ? Date.now() - visibleSince : 0);
  const visibleMs = () => earlierVisibleMs + stretchMs();
  const visitMs = () => (visit?.seen ?? 0) + stretchMs();

  const checkEngaged = () => {
    if (!visit || visit.engaged || !interacted || visibleMs() < ENGAGED_AFTER_MS) return;
    saveVisit({ ...visit, engaged: true });
    send(payload("engaged"));
  };

  const checkSession = () => {
    if (!visit || visit.session || !visit.acted || visitMs() < SESSION_AFTER_MS) return;
    saveVisit({ ...visit, session: true });
    send(payload("session"));
  };

  const stopTimers = () => {
    clearTimeout(engagedTimer);
    clearTimeout(sessionTimer);
  };

  const scheduleStays = () => {
    stopTimers();
    if (!visibleSince) return;
    if (!visit?.engaged) engagedTimer = setTimeout(guard(checkEngaged), Math.max(0, ENGAGED_AFTER_MS - visibleMs()));
    if (!visit?.session) sessionTimer = setTimeout(guard(checkSession), Math.max(0, SESSION_AFTER_MS - visitMs()));
  };

  /** Report the current visible stretch, up to `end`, as a `leave`. */
  const endStretch = (end: number) => {
    const lasted = Math.max(0, end - visibleSince);
    earlierVisibleMs += lasted;
    visibleSince = 0;
    stopTimers();
    send(payload("leave", { sec: Math.round(lasted / 1000) }));
  };

  /**
   * Move this page to another visit (`enter` sets it): the current one's
   * visible time ends with its latest activity, and engagement starts over.
   */
  const switchVisit = (now: number, enter: () => void) => {
    const visible = !!visibleSince;
    if (visible && visit && visit.at > visibleSince) endStretch(visit.at);
    earlierVisibleMs = 0;
    interacted = false;
    enter();
    if (visible) {
      visibleSince = now;
      scheduleStays();
    }
  };

  /**
   * Catch up with the tab's stored visit, which another page of this tab may
   * have moved on (e.g. while this one sat in the back/forward cache). The
   * same visit keeps the newest activity; a different one starts engagement
   * over.
   */
  const reloadVisit = (now: number) => {
    const stored = readJson("sessionStorage", VISIT_KEY);
    if (!isVisitState(stored)) return;
    const adopt = (next: VisitState) => {
      visit = next;
      lastActivitySaved = stored.at;
    };
    if (visit?.start === stored.start) adopt({ ...stored, at: Math.max(visit.at, stored.at) });
    else if (!visit || stored.start > visit.start) switchVisit(now, () => adopt(stored));
  };

  // A tab idle (visible or in the background) for 30 minutes or more starts a
  // new visit on its next activity, event or return, like a page loaded after
  // the same idle time. It has no referrer.
  renewIdleVisit = (now) => {
    if (isContinuingVisit(visit, now)) return;
    reloadVisit(now);
    if (!isContinuingVisit(visit, now)) switchVisit(now, () => beginVisit(now, "direct"));
  };

  const onActivity = () => {
    const now = Date.now();
    renewIdleVisit(now);
    interacted = true;
    touchVisit(now);
    if (visit && !visit.acted) saveVisit({ ...visit, acted: true });
    checkEngaged();
    checkSession();
  };

  const onHidden = () => {
    if (!visibleSince) return;
    const now = Date.now();
    // Hiding is no activity: an expired visit stays expired and its visible
    // time ends with its latest activity.
    if (!isContinuingVisit(visit, now)) return endStretch(Math.max(visibleSince, visit?.at ?? 0));
    touchVisit(now, true);
    if (visit) saveVisit({ ...visit, seen: visitMs() });
    endStretch(now);
  };

  const onVisible = () => {
    if (visibleSince) return;
    const now = Date.now();
    renewIdleVisit(now);
    visibleSince = now;
    scheduleStays();
  };

  // A page restored from the back/forward cache picks up where the tab's other
  // pages left the visit, or starts a new one if it went stale meanwhile.
  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    reloadVisit(Date.now());
    renewIdleVisit(Date.now());
    if (document.visibilityState === "visible") onVisible();
  };

  window.addEventListener("pageshow", (event) => guard(() => onPageShow(event))());
  document.addEventListener(
    "visibilitychange",
    guard(() => (document.visibilityState === "visible" ? onVisible() : onHidden())),
  );
  window.addEventListener("pagehide", guard(onHidden));
  // Not `scroll`: it also fires when a script or the browser moves the page.
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart"]) {
    window.addEventListener(type, guard(onActivity), { passive: true, capture: true });
  }
  scheduleStays();
}

/** Run a listener without letting a telemetry failure reach the page. */
function guard(fn: () => void) {
  return () => {
    try {
      fn();
    } catch {
      // Telemetry never reaches the page.
    }
  };
}

/**
 * Send a product event. Adds the visit's source, the page language and the
 * browser's day count; counted events also carry how many this browser sent.
 * `oncePerVisit` drops repeats within the same visit.
 */
export function track(
  event: ProductEvent,
  { detail, oncePerVisit = false }: { detail?: string; oncePerVisit?: boolean } = {},
) {
  try {
    startTelemetry();
    const now = Date.now();
    renewIdleVisit(now);
    if (!visit) return;
    if (oncePerVisit) {
      if (visit.once?.includes(event)) return;
      saveVisit({ ...visit, once: [...(visit.once ?? []), event] });
    }
    touchVisit(now, true);
    let nth = 0;
    const state = readState();
    if (state) {
      const counted = countEvent(state, event);
      if (counted.nth) writeState(counted.state);
      nth = counted.nth;
    }
    send(payload(event, { x: detail ? cleanToken(detail) : undefined, n: nth || undefined }));
  } catch {
    // Telemetry never reaches the page.
  }
}
