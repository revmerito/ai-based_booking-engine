// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../../public/_worker.js";

afterEach(() => vi.unstubAllGlobals());

describe("public booking edge routing", () => {
  it("forwards public booking API paths/query and only booking cookies", async () => {
    const upstream = vi.fn(async (_request: Request) => new Response("native", { headers: { "Set-Cookie": "__Host-booking_session=new; Secure; HttpOnly; Path=/" } }));
    vi.stubGlobal("fetch", upstream);
    const assets = vi.fn();
    const response = await worker.fetch(new Request("https://app.staybooker.ai/api/v1/public/hotels/powerhouse/rooms?check_in=2027-01-01", { headers: { Cookie: "dashboard_session=private; __Host-booking_session=capability; guestLanguage=hi", Authorization: "Bearer dashboard-token" } }), { ASSETS: { fetch: assets } });
    const request = upstream.mock.calls[0][0] as Request;
    expect(request.url).toBe("https://public-booking-go-production.up.railway.app/api/v1/public/hotels/powerhouse/rooms?check_in=2027-01-01");
    expect(request.headers.get("cookie")).toBe("__Host-booking_session=capability; guestLanguage=hi");
    expect(request.headers.has("authorization")).toBe(false);
    expect(response.headers.get("set-cookie")).toContain("__Host-booking_session=new");
    expect(assets).not.toHaveBeenCalled();
  });

  it("preserves signed raw bodies and the browser origin", async () => {
    const raw = '{ "event": "payment.captured" }';
    const upstream = vi.fn(async (request: Request) => {
      expect(await request.text()).toBe(raw);
      expect(request.headers.get("origin")).toBe("https://app.staybooker.ai");
      expect(request.headers.get("x-razorpay-signature")).toBe("raw-signature");
      return new Response("retry", { status: 409 });
    });
    vi.stubGlobal("fetch", upstream);
    const response = await worker.fetch(new Request("https://app.staybooker.ai/api/v1/public/razorpay/webhook", { method: "POST", body: raw, headers: { Origin: "https://app.staybooker.ai", "X-Razorpay-Signature": "raw-signature" } }), { ASSETS: { fetch: vi.fn() } });
    expect(response.status).toBe(409);
  });

  it.each(["/dashboard", "/book/powerhouse/rooms", "/book/powerhouse/checkout", "/book/powerhouse/chat", "/api/v1/public/chat/guest"])("keeps %s on the existing handler", async (path) => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const assets = vi.fn(async () => new Response("existing"));
    const response = await worker.fetch(new Request("https://app.staybooker.ai" + path), { ASSETS: { fetch: assets } });
    expect(await response.text()).toBe("existing");
    expect(assets).toHaveBeenCalledOnce();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("fails closed when the Go booking API is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("upstream unavailable"); }));
    const assets = vi.fn();
    const response = await worker.fetch(new Request("https://app.staybooker.ai/api/v1/public/bookings", { method: "POST" }), { ASSETS: { fetch: assets } });
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(assets).not.toHaveBeenCalled();
  });

  it("uses the configured Go origin when one is set", async () => {
    const upstream = vi.fn(async (_request: Request) => new Response("{}"));
    vi.stubGlobal("fetch", upstream);
    await worker.fetch(new Request("https://staging.staybooker.ai/api/v1/public/booking-session"), { ASSETS: { fetch: vi.fn() }, PUBLIC_BOOKING_GO_ORIGIN: "https://go-staging.example.com" });
    expect((upstream.mock.calls[0][0] as Request).url).toBe("https://go-staging.example.com/api/v1/public/booking-session");
  });

  it("serves existing bundles and 404s missing ones instead of the SPA shell", async () => {
    const js = new Response("export{}", { headers: { "Content-Type": "application/javascript" } });
    const shell = new Response("<!doctype html>", { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=31536000, immutable" } });
    const ok = await worker.fetch(new Request("https://app.staybooker.ai/assets/app-1.js"), { ASSETS: { fetch: vi.fn(async () => js) } });
    expect(await ok.text()).toBe("export{}");
    const missing = await worker.fetch(new Request("https://app.staybooker.ai/assets/gone-2.js"), { ASSETS: { fetch: vi.fn(async () => shell) } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
  });

  it("forwards Super Admin API calls with the bearer token but no cookies", async () => {
    const upstream = vi.fn(async (_request: Request) => new Response("[]"));
    vi.stubGlobal("fetch", upstream);
    await worker.fetch(new Request("https://superadmin.staybooker.ai/api/v1/superadmin/hotels?x=1", { headers: { Authorization: "Bearer t", Cookie: "a=b" } }), { ASSETS: { fetch: vi.fn() }, SUPERADMIN_GO_ORIGIN: "https://superadmin-go.example.com" });
    const request = upstream.mock.calls[0][0] as Request;
    expect(request.url).toBe("https://superadmin-go.example.com/api/v1/superadmin/hotels?x=1");
    expect(request.headers.get("authorization")).toBe("Bearer t");
    expect(request.headers.has("cookie")).toBe(false);
  });

  it("falls back to the Python API for Super Admin calls until Go is configured", async () => {
    const upstream = vi.fn(async (_request: Request) => new Response("{}"));
    vi.stubGlobal("fetch", upstream);
    await worker.fetch(new Request("https://app.staybooker.ai/api/v1/admin/stats"), { ASSETS: { fetch: vi.fn() } });
    expect((upstream.mock.calls[0][0] as Request).url).toBe("https://api.staybooker.ai/api/v1/admin/stats");
  });
});
