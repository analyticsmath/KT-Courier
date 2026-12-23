"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";

const MIN_REPORT_INTERVAL_MS = 25_000;

/**
 * Foreground-only, driver-consented GPS streaming. Never fetches an external
 * destination or saves precise coordinates in client storage.
 * Canonical assignment ownership, plausibility and terminal-order controls
 * remain enforced by the location-evidence endpoint.
 */
export function DriverLiveLocationSharing({
  assignmentId,
  assignmentVersion,
}: {
  assignmentId: string;
  assignmentVersion: number;
}) {
  const heartbeat = useRef<number | undefined>(undefined);
  const watchId = useRef<number | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const lastSent = useRef(0);
  const generation = useRef(0);
  const alive = useRef(true);
  const [sharing, setSharing] = useState(false);
  const [status, setStatus] = useState("Live location is off.");

  const stopSharing = useCallback((message: string) => {
    if (watchId.current !== null && typeof navigator !== "undefined" && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchId.current);
      watchId.current = null;
    }
    window.clearInterval(heartbeat.current);
    generation.current += 1;
    inFlight.current?.abort();
    inFlight.current = null;
    setSharing(false);
    setStatus(message);
  }, []);

  useEffect(() => {
    alive.current = true;
    const stopOnHidden = () => {
      if (document.visibilityState === "hidden" && watchId.current !== null) {
        stopSharing("Location sharing paused because this delivery page is no longer visible. Select Start live sharing to resume.");
      }
    };
    document.addEventListener("visibilitychange", stopOnHidden);
    return () => {
      alive.current = false;
      window.clearInterval(heartbeat.current);
      generation.current += 1;
      inFlight.current?.abort();
      inFlight.current = null;
      document.removeEventListener("visibilitychange", stopOnHidden);
      if (watchId.current !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchId.current);
        watchId.current = null;
      }
    };
  }, [assignmentId, assignmentVersion, stopSharing]);

  async function submitPosition(position: GeolocationPosition) {
    if (!alive.current || watchId.current === null || document.visibilityState !== "visible" || inFlight.current) return;
    const session = generation.current;
    const now = Date.now();
    if (now - lastSent.current < MIN_REPORT_INTERVAL_MS) return;
    const capturedAt = new Date(position.timestamp);
    const { latitude, longitude, accuracy, heading, speed } = position.coords;
    if (!Number.isFinite(capturedAt.getTime()) || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
        !Number.isFinite(longitude) || Math.abs(longitude) > 180 || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 10_000) {
      setStatus("Waiting for a valid GPS reading.");
      return;
    }
    lastSent.current = now;
    const controller = new AbortController();
    inFlight.current = controller;
    const timeout = window.setTimeout(() => {
      if (inFlight.current !== controller) return;
      controller.abort();
      inFlight.current = null;
      setStatus("Location update timed out. Sharing will retry with a fresh GPS reading.");
    }, 15_000);
    controller.signal.addEventListener("abort", () => window.clearTimeout(timeout), { once: true });
    try {
      const response = await fetch(`/api/driver/assignments/${encodeURIComponent(assignmentId)}/location`, {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operationId: crypto.randomUUID(),
          assignmentVersion,
          latitude,
          longitude,
          clientCapturedAt: capturedAt.toISOString(),
          accuracyMeters: accuracy,
          headingDegrees: heading !== null && heading >= 0 && heading <= 360 ? heading : undefined,
          speedMetersPerSecond: speed !== null && speed >= 0 && speed <= 100 ? speed : undefined,
          source: "DEVICE_GPS",
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (controller.signal.aborted || !alive.current || watchId.current === null || session !== generation.current) return;
      if (!response.ok) {
        if ([401, 403, 404, 409, 410].includes(response.status)) {
          stopSharing("Location sharing stopped: your assignment or session changed. Refresh the delivery before restarting.");
          return;
        }
        setStatus("Location update failed; keeping sharing active while this page is open.");
        return;
      }
      const accepted = result.validationStatus === "ACCEPTED";
      setStatus(accepted
        ? `Verified location shared at ${new Date().toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}.`
        : "The last GPS point needs verification; use Record Location near the destination.");
    } catch {
      if (!controller.signal.aborted && alive.current && watchId.current !== null && session === generation.current) setStatus("Network unavailable. Sharing will retry on the next GPS update.");
    } finally {
      window.clearTimeout(timeout);
      if (inFlight.current === controller) inFlight.current = null;
    }
  }

  function startSharing() {
    if (!navigator.geolocation || !window.isSecureContext) {
      setStatus("Live location requires an HTTPS connection and a device with GPS/location permission.");
      return;
    }
    if (watchId.current !== null || document.visibilityState !== "visible") return;
    setStatus("Requesting location permission…");
    lastSent.current = 0;
    const session = ++generation.current;
    const options = { enableHighAccuracy: true, maximumAge: 0, timeout: 20_000 };
    const send: PositionCallback = position => {
      if (session === generation.current) void submitPosition(position);
    };
    const unavailable: PositionErrorCallback = error => {
      if (session !== generation.current) return;
      if (error.code === 1) {
        stopSharing("Location permission was denied. Enable it in your browser settings to share GPS.");
      } else {
        setStatus("GPS temporarily unavailable. Waiting for a fresh reading.");
      }
    };
    try {
      watchId.current = navigator.geolocation.watchPosition(send, unavailable, options);
    } catch {
      stopSharing("Device location is unavailable. Check your browser permissions.");
      return;
    }
    // Some devices only fire watchPosition when moving. Ask for a new fix
    // during stops, without extending the lifetime of an earlier observation.
    heartbeat.current = window.setInterval(() => {
      if (session !== generation.current || document.visibilityState !== "visible" ||
        inFlight.current || Date.now() - lastSent.current < MIN_REPORT_INTERVAL_MS) return;
      try {
        navigator.geolocation.getCurrentPosition(send, unavailable, options);
      } catch {
        stopSharing("Device location is unavailable. Check your browser permissions.");
      }
    }, 45_000);
    setSharing(true);
  }

  return <div className="space-y-2 rounded-xl border border-[var(--kt-soft-border)] p-3" aria-label="Live delivery location sharing">
    <p className="text-sm font-semibold">Live delivery location</p>
    <p className="text-xs text-[var(--kt-text-muted)]">
      Share verified GPS updates while this delivery page stays open and visible.
      Customers see only approximate location while the delivery is in progress.
      Sharing stops when you turn it off, close the page, or leave the tab.
      Background tracking is not supported by the web browser.
    </p>
    <Button type="button" variant={sharing ? "secondary" : "primary"}
      onClick={sharing ? () => stopSharing("Live location is off.") : startSharing}>
      {sharing ? "Stop live sharing" : "Start live sharing"}
    </Button>
    <p role="status" aria-live="polite" className="text-xs text-[var(--kt-text-muted)]">{status}</p>
  </div>;
}
