"use client";

import { useEffect } from "react";
import { startTelemetry } from "@/lib/telemetry";

/** Starts anonymous product telemetry once per page load (see lib/telemetry). */
export function Telemetry() {
  useEffect(() => {
    startTelemetry();
  }, []);

  return null;
}
