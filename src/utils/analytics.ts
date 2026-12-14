const GA_ID_PATTERN = /^G-[A-Z0-9]{4,20}$/i;

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
  }
}

let initializedGaId: string | null = null;
let initPromise: Promise<string | null> | null = null;

export function isValidGaMeasurementId(value: unknown): value is string {
  return typeof value === "string" && GA_ID_PATTERN.test(value.trim());
}

function injectGtagScript(measurementId: string): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  if (initializedGaId === measurementId) return;

  window.dataLayer = window.dataLayer || [];
  if (!window.gtag) {
    window.gtag = function gtag(...args: unknown[]) {
      window.dataLayer?.push(args);
    };
  }

  const existing = document.querySelector(
    `script[src^="https://www.googletagmanager.com/gtag/js?id="]`
  );
  if (!existing) {
    const script = document.createElement("script");
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(
      measurementId
    )}`;
    document.head.appendChild(script);
  }

  window.gtag("js", new Date());
  window.gtag("config", measurementId, {
    anonymize_ip: true,
    send_page_view: false,
  });
  initializedGaId = measurementId;
}

export async function initGoogleAnalytics(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  if (initializedGaId) return initializedGaId;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const buildTimeId = import.meta.env.VITE_GA_MEASUREMENT_ID;
    if (isValidGaMeasurementId(buildTimeId)) {
      const normalized = buildTimeId.trim().toUpperCase();
      injectGtagScript(normalized);
      return normalized;
    }

    try {
      const res = await fetch("/api/public-config");
      if (res.ok) {
        const data = (await res.json()) as { gaMeasurementId?: unknown };
        if (isValidGaMeasurementId(data?.gaMeasurementId)) {
          const normalized = data.gaMeasurementId.trim().toUpperCase();
          injectGtagScript(normalized);
          return normalized;
        }
      }
    } catch {
      // Analytics optional if public config unavailable
    }
    return null;
  })();

  return initPromise;
}

export function trackPageView(pagePath: string, pageTitle: string): void {
  if (typeof window === "undefined" || typeof window.gtag !== "function") {
    return;
  }
  window.gtag("event", "page_view", {
    page_path: pagePath,
    page_title: pageTitle,
    page_location: window.location.href,
  });
}

export function trackAnalyticsEvent(
  eventName: string,
  params?: Record<string, string | number | boolean>
): void {
  if (typeof window === "undefined" || typeof window.gtag !== "function") {
    return;
  }
  window.gtag("event", eventName, params || {});
}

export function getActiveGaMeasurementId(): string | null {
  return initializedGaId;
}
