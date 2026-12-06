import { useEffect } from "react";

import { onVisitStart, track, type ProductEvent } from "@/lib/telemetry";

/**
 * Send `event` once per visit while mounted and `enabled`: now, and again each
 * time a visit starts while the page stays open (e.g. after 30 idle minutes).
 */
export function useTrackOncePerVisit(event: ProductEvent, detail: string, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const send = () => track(event, { detail, oncePerVisit: true });
    send();
    return onVisitStart(send);
  }, [event, detail, enabled]);
}
