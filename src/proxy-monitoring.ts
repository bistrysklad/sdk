export type ProxyProbeResult = {
  reachable: boolean;
  elapsedMs: number;
};

export type ProxyVisitOptions = {
  /** Stable id for the site being measured. */
  site: string;
  /** The path used to serve the page, supplied by the site's trusted ingress. */
  ingress: string;
  /** Tiny, uncached HTTPS images on independently routed hostnames. */
  probes: Record<string, string>;
  /** Same-origin endpoint accepting a text/plain JSON sample. */
  reportUrl: string;
  timeoutMs?: number;
};

const inFlight = new Set<string>();
const completed = new Set<string>();

function probeImage(url: string, timeoutMs: number): Promise<ProxyProbeResult> {
  return new Promise((resolve) => {
    const image = new Image();
    const start = performance.now();
    const timer = setTimeout(() => finish(false), timeoutMs);
    function finish(reachable: boolean) {
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      image.removeAttribute("src");
      resolve({
        reachable,
        elapsedMs: Math.round(Math.min(timeoutMs, performance.now() - start)),
      });
    }
    image.crossOrigin = "anonymous";
    image.referrerPolicy = "no-referrer";
    image.onload = () => finish(image.naturalWidth > 0);
    image.onerror = () => finish(false);
    image.src = url;
  });
}

/** Samples one browser per UTC day and site. Successful samples are deduplicated
 * locally and carry a new random identifier each day. No app session is read. */
export async function collectProxyVisit(
  options: ProxyVisitOptions,
): Promise<boolean> {
  if (typeof window === "undefined" || !window.isSecureContext) return false;
  const endpoint = new URL(options.reportUrl, window.location.origin);
  if (
    endpoint.origin !== window.location.origin ||
    endpoint.username ||
    endpoint.password
  )
    throw new TypeError(
      "Proxy monitoring requires a same-origin report endpoint",
    );
  const probes = Object.entries(options.probes);
  if (
    !probes.length ||
    probes.length > 8 ||
    probes.some(([, value]) => {
      const url = new URL(value);
      return url.protocol !== "https:" || !!url.username || !!url.password;
    })
  )
    throw new TypeError("Provide between one and eight HTTPS image probes");

  const day = new Date().toISOString().slice(0, 10);
  const key = `bistrysklad:proxy-monitor:${options.site}`;
  if (inFlight.has(key) || completed.has(`${key}:${day}`)) return false;
  let id: string = crypto.randomUUID();
  try {
    const previous = localStorage.getItem(key)?.split("/");
    if (previous?.[0] === day) {
      if (previous[2] === "done") return false;
      if (/^[a-f0-9-]{36}$/.test(previous[1] ?? "")) id = previous[1];
    }
    localStorage.setItem(key, `${day}/${id}`);
  } catch {
    // Some embedded WebViews disable durable storage.
  }
  inFlight.add(key);
  try {
    const timeoutMs = Math.max(250, Math.min(10000, options.timeoutMs || 4500));
    const results = Object.fromEntries(
      await Promise.all(
        probes.map(async ([path, url]) => [
          path,
          await probeImage(url, timeoutMs),
        ]),
      ),
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(endpoint, {
      method: "POST",
      body: JSON.stringify({
        day,
        id,
        ingress: options.ingress,
        probes: results,
      }),
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      credentials: "omit",
      cache: "no-store",
      keepalive: true,
      redirect: "error",
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    if (!response.ok) return false;
    completed.add(`${key}:${day}`);
    try {
      localStorage.setItem(key, `${day}/${id}/done`);
    } catch {
      // The in-memory sample guard still applies.
    }
    return true;
  } catch {
    return false;
  } finally {
    inFlight.delete(key);
  }
}
