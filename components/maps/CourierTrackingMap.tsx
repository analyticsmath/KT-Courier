"use client";

import { useEffect, useRef, useState } from "react";
import { GOOGLE_MAPS_AUTH_FAILURE, loadGoogleBrowserMaps } from "@/lib/maps/google-browser-loader";
import { trackingMapPoints, type TrackingMapPoint } from "@/lib/maps/tracking-map-presentation";
import { isFreshTrackingObservation, MAX_LIVE_TRACKING_AGE_MS } from "@/lib/maps/tracking-freshness";

type TrackingProps = { reference: string; scope: "MARKETPLACE" | "PARCEL" };

export function CourierTrackingMap(props: TrackingProps) {
  return <ScopedTrackingMap key={`${props.scope}:${props.reference}`} {...props} />;
}

function ScopedTrackingMap({ reference, scope }: TrackingProps) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<google.maps.Map | null>(null);
  const markers = useRef<google.maps.marker.AdvancedMarkerElement[]>([]);
  const [ready, setReady] = useState(false);
  const [points, setPoints] = useState<TrackingMapPoint[]>([]);
  const [locationStatus, setLocationStatus] = useState("Checking the latest delivery location…");
  const [mapStatus, setMapStatus] = useState("");
  const keyConfigured = Boolean(process.env.NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY);

  useEffect(() => {
    if (!keyConfigured) return;
    let active = true;
    const failed = () => { if (active) { setReady(false); setMapStatus("The map is temporarily unavailable. Approximate location details remain available below."); } };
    window.addEventListener(GOOGLE_MAPS_AUTH_FAILURE, failed);
    void loadGoogleBrowserMaps().then(() => {
      if (!active || !container.current) return;
      map.current = new google.maps.Map(container.current, { center: { lat: -26.2041, lng: 28.0473 }, zoom: 10, mapId: process.env.NEXT_PUBLIC_GOOGLE_MAPS_MAP_ID || "DEMO_MAP_ID", mapTypeControl: false, streetViewControl: false, gestureHandling: "cooperative" });
      setMapStatus("");
      setReady(true);
    }, failed);
    return () => { active = false; window.removeEventListener(GOOGLE_MAPS_AUTH_FAILURE, failed); markers.current.forEach(marker => { marker.map = null; }); markers.current = []; map.current = null; };
  }, [keyConfigured]);

  useEffect(() => {
    let request: AbortController | undefined;
    let timer: number | undefined;
    let stopped = false;
    const endpoint = scope === "MARKETPLACE" ? `/api/marketplace-orders/${encodeURIComponent(reference)}/tracking` : `/api/tracking/orders/${encodeURIComponent(reference)}/location`;

    function cancel() {
      window.clearTimeout(timer);
      request?.abort();
      request = undefined;
    }

    function retry() {
      if (!stopped) timer = window.setTimeout(refresh, 30_000);
    }

    async function refresh() {
      if (stopped || document.visibilityState !== "visible") return;
      const controller = new AbortController();
      request = controller;
      timer = window.setTimeout(() => {
        cancel();
        setPoints([]);
        setLocationStatus("Location update timed out. Retrying in 30 seconds.");
        retry();
      }, 12_000);
      try {
        const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!response.ok) {
          stopped = [401, 403, 404, 410].includes(response.status);
          throw Error("Location is not available at this stage.");
        }
        const next = trackingMapPoints(await response.json(), scope, reference);
        if (controller.signal.aborted) return;
        setPoints(next);
        setLocationStatus(next.length
          ? "Waiting for a fresh courier location."
          : "Courier location is not available at this stage.");
      } catch {
        if (!controller.signal.aborted) {
          setPoints([]);
          setLocationStatus("Courier location is unavailable. Check your delivery status for updates.");
        }
      } finally {
        if (request === controller) {
          window.clearTimeout(timer);
          request = undefined;
          retry();
        }
      }
    }
    function onVisibility() {
      cancel();
      setPoints([]);
      void refresh();
    }
    document.addEventListener("visibilitychange", onVisibility);
    void refresh();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      cancel();
    };
  }, [reference, scope]);

  // A marker's lifetime is bounded by its observation time, even between polls.
  useEffect(() => {
    if (!points.length) return;
    const firstExpiry = Math.min(...points.map(point => Date.parse(point.observedAt))) + MAX_LIVE_TRACKING_AGE_MS;
    const timer = window.setTimeout(() => {
      const now = Date.now();
      setPoints(current => current.filter(point => isFreshTrackingObservation(point.observedAt, now)));
    }, Math.max(0, firstExpiry - Date.now() + 1));
    return () => window.clearTimeout(timer);
  }, [points]);

  useEffect(() => {
    markers.current.forEach(marker => { marker.map = null; });
    markers.current = [];
    if (!ready || !map.current) return;
    markers.current = points.map(point => new google.maps.marker.AdvancedMarkerElement({ map: map.current, position: { lat: point.latitude, lng: point.longitude }, title: point.isQaSimulated ? `${point.label} courier — simulated QA test location` : `${point.label} courier — last reported location` }));
    if (points.length === 1) { map.current.panTo({ lat: points[0]!.latitude, lng: points[0]!.longitude }); map.current.setZoom(13); }
    else if (points.length > 1) { const bounds = new google.maps.LatLngBounds(); points.forEach(point => bounds.extend({ lat: point.latitude, lng: point.longitude })); map.current.fitBounds(bounds, 48); }
  }, [ready, points]);

  return <div className="space-y-3">
    {keyConfigured ? <div hidden={!points.length || !ready} ref={container} aria-label="Delivery tracking map" className="h-72 w-full rounded-xl border bg-[var(--kt-cloud-blue)]" /> : null}
    {mapStatus ? <p role="status" className="text-sm text-[var(--kt-text-muted)]">{mapStatus}</p> : null}
    <p role="status" className="text-sm text-[var(--kt-text-muted)]">{
      !points.length ? locationStatus : points.some(point => point.isQaSimulated)
        ? "Simulated QA acceptance location (non-physical sandbox test evidence). Updates every 30 seconds while this page is open."
        : "Courier’s last reported location. Updates every 30 seconds while this page is open."
    }</p>
    {points.length > 0 && <ul className="space-y-1 text-xs">{points.map(point => <li key={point.id}>{point.label}: last report {new Date(point.observedAt).toLocaleString("en-ZA", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Johannesburg" })} SAST. Location is {point.isQaSimulated ? "QA simulated (non-physical test evidence)" : "approximate"}.</li>)}</ul>}
  </div>;
}
