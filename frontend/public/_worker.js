// Cloudflare Pages routes public booking execution to the native Go service.
// Dashboard assets and the separate AI concierge keep the Pages asset handler.
export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    const path = incoming.pathname;
    const chatPage = /^\/book\/[^/]+\/chat\/?$/.test(path);
    const native =
      (path.startsWith("/book/") && !chatPage) ||
      path.startsWith("/booking-assets/") ||
      (path.startsWith("/api/v1/public/") &&
        !path.startsWith("/api/v1/public/chat/"));
    if (!native) return env.ASSETS.fetch(request);

    const target = new URL(request.url);
    const upstream = new URL("https://public-booking-go-production.up.railway.app");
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
