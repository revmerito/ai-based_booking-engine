import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Call = { url: string; init?: RequestInit };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function load(handler: (url: string, init?: RequestInit) => Response) {
  vi.resetModules();
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/booking-session")) return json({ ready: true });
    return handler(url, init);
  }));
  const client = await import("@/core/api/publicBooking");
  return { client, calls };
}

const payload = {
  check_in: new Date(2027, 0, 10),
  check_out: new Date(2027, 0, 12),
  guest: { first_name: "Asha", last_name: "Rao", email: "asha@example.com", phone: "+919876543210" },
  rooms: [{ room_type_id: "deluxe", room_type_name: "Deluxe", rate_plan_id: "bb", rate_plan_name: "Breakfast", guests: "3", adults: 2, children: 1, price_per_night: 1000, total_price: 2000 }],
  addons: [],
  payment_method: "pay_at_property",
  idempotency_key: "ignored-by-go",
  claimed_offer_ids: [],
};

describe("public booking client (native Go)", () => {
  beforeEach(() => vi.stubEnv("VITE_PUBLIC_BOOKING_GO", ""));
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("quotes, then books with the quoted total, Go headers and per-room occupancy", async () => {
    const { client, calls } = await load((url) => url.endsWith("/quotes") ? json({ total_amount: 2360 }) : json({ id: "b1", booking_number: "BK1" }));
    const booking = await client.createPublicBooking(payload, { hotelSlug: "powerhouse", idempotencyKey: "0123456789abcdef-key", displayedTotal: 2360 });
    expect(booking).toEqual({ id: "b1", booking_number: "BK1" });
    const book = calls.find((c) => c.url === "/api/v1/public/bookings")!;
    const body = JSON.parse(String(book.init!.body));
    expect(body).toMatchObject({ hotel_slug: "powerhouse", check_in: "2027-01-10", check_out: "2027-01-12", expected_total: 2360 });
    expect(body.rooms[0]).toMatchObject({ guests: 2, children: 1 });
    expect(body).not.toHaveProperty("idempotency_key");
    expect(book.init!.headers).toMatchObject({ "X-Booking-Request": "1", "Idempotency-Key": "0123456789abcdef-key" });
    expect(book.init!.credentials).toBe("same-origin");
  });

  it("stops before booking when the authoritative total differs, then accepts it", async () => {
    const { client, calls } = await load((url) => url.endsWith("/quotes") ? json({ total_amount: 2500 }) : json({ id: "b1" }));
    const opts = { hotelSlug: "powerhouse", idempotencyKey: "0123456789abcdef-key", displayedTotal: 2360 };
    await expect(client.createPublicBooking(payload, opts)).rejects.toMatchObject({ name: "PriceChangedError", quotedTotal: 2500 });
    expect(calls.some((c) => c.url === "/api/v1/public/bookings")).toBe(false);
    await client.createPublicBooking(payload, { ...opts, acceptedTotal: 2500 });
    expect(calls.some((c) => c.url === "/api/v1/public/bookings")).toBe(true);
  });

  it("hides rewards until the guest proves the email", async () => {
    const { client } = await load(() => json({ detail: "Verify your guest email to continue" }, 403));
    await expect(client.postLoyaltyCheck({ email: "asha@example.com", hotel_id: "h1" })).resolves.toMatchObject({ is_repeat_guest: false, points_balance: 0, needs_verification: true });
  });

  it("asks for email proof when cancelling from another browser", async () => {
    const { client } = await load(() => json({ detail: "Verify your guest email to continue" }, 403));
    await expect(client.cancelBooking(false, { booking_number: "BK1", email: "asha@example.com" })).rejects.toMatchObject({ name: "EmailVerificationRequired" });
  });

  it("asks once for a hotel but always afresh for prices", async () => {
    const { client, calls } = await load(() => json({}));
    await Promise.all(["/hotels/h", "/hotels/h", "/hotels/h/rooms?a=1", "/hotels/h/rooms?a=1"].map((p) => client.publicGet(p)));
    expect(calls.filter((c) => c.url.endsWith("/hotels/h"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes("/rooms?"))).toHaveLength(2);
  });

  it("does not wait for a probe, or leave Go, on the live site", async () => {
    vi.stubEnv("PROD", true);
    const { client, calls } = await load(() => json({}));
    await client.publicGet("/hotels/h");
    expect(calls.map((c) => c.url)).toEqual(["/api/v1/public/hotels/h"]);
  });

  it("falls back to the legacy API when the Go route is absent", async () => {
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } })));
    const client = await import("@/core/api/publicBooking");
    await expect(client.publicBookingMode()).resolves.toBe("python");
  });
});
