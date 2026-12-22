// Cloudflare Pages keeps serving the React booking pages (/book/*) as assets.
// Only the public booking API is routed to the native Go service, which the
// React pages call on this same origin. The AI concierge API stays in Python.
export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    const path = incoming.pathname;
    const native =
      path.startsWith("/api/v1/public/") && !path.startsWith("/api/v1/public/chat/");
    if (path.startsWith("/assets/")) {
      // A missing hashed bundle must 404. Pages would otherwise serve the SPA
      // shell with the immutable /assets/* cache header, permanently poisoning
      // that chunk URL in browsers that requested it during a deploy.
      const asset = await env.ASSETS.fetch(request);
      if ((asset.headers.get("content-type") || "").includes("text/html")) {
        return new Response("Not found", {
          status: 404,
          headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      return asset;
    }
    if (!native) return env.ASSETS.fetch(request);

    const target = new URL(request.url);
    // PUBLIC_BOOKING_GO_ORIGIN lets staging/preview point at their own Go service.
    const upstream = new URL(env.PUBLIC_BOOKING_GO_ORIGIN || "https://public-booking-go-production.up.railway.app");
    target.protocol = upstream.protocol;
    target.host = upstream.host;
    const forwarded = new Request(target, request);
    const headers = forwarded.headers;
    headers.delete("host");
    headers.delete("authorization");
    const cookies = (headers.get("cookie") || "")
      .split(";")
      .map((value) => value.trim())
      .filter((value) => /^(?:__Host-booking_session|guestLanguage)=/.test(value));
    if (cookies.length) headers.set("cookie", cookies.join("; "));
    else headers.delete("cookie");
    // Preserve Origin and signed bytes. Go enforces the configured finite
    // origin list, CSRF header, session ownership and provider signatures.
    try {
      return await fetch(forwarded, { redirect: "manual" });
    } catch {
      return new Response("Booking is temporarily unavailable. Please retry.", {
        status: 503,
        headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" },
      });
    }
  },
};
