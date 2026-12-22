import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(resolve(process.cwd(), "../public-booking/internal/web/static/booking.js"), "utf8");
const identity = '<button id="send-code" type="button"></button><button id="verify-code" type="button"></button><input id="identity-code"><p id="identity-status"></p>';

function fixture(page: string, html: string) {
  const dom = new JSDOM(`<body data-hotel="test-hotel" data-page="${page}" data-currency="INR"><p id="notice" hidden></p>${html}</body>`, { url: `https://book.example.com/book/test-hotel/${page}`, runScripts: "outside-only" });
  const { window } = dom;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(window.crypto, "subtle", { value: webcrypto.subtle });
  Object.assign(window, { TextEncoder });
  let releaseSession!: () => void;
  const session = new Promise<void>((resolve) => { releaseSession = resolve; });
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  window.fetch = vi.fn(async (path: string, options?: RequestInit) => {
    if (path.endsWith("booking-session")) await session;
    const body = options?.body ? JSON.parse(String(options.body)) : {};
    requests.push({ path, body });
    let result: unknown = {};
    if (path.endsWith("/quotes")) result = { total_amount: 2360, subtotal_amount: 2000, tax_amount: 360, discount_amount: 0 };
    if (path.endsWith("/addons")) result = [];
    if (path.endsWith("/bookings/cancel-request")) result = { booking_number: "BK123", status: "confirmed", potential_fee: 0, potential_refund: 0 };
    if (path.endsWith("/bookings/cancel-confirm")) result = { status: "cancelled", message: "Cancellation recorded" };
    if (path.endsWith("/bookings")) return { ok: false, json: async () => ({ detail: "Booking request received by fixture" }) } as Response;
    return { ok: true, json: async () => result } as Response;
  }) as typeof window.fetch;
  return { dom, window, requests, releaseSession };
}

describe("native Go browser form submission", () => {
  it("retains checkout fields while waiting for the browser session", async () => {
    const f = fixture("checkout", `<form id="guest"><input name="first_name" value="Native"><input name="last_name" value="Guest"><input name="email" value="guest@example.com"><input name="phone" value="+919876543210"><textarea name="special_requests">Late arrival</textarea><select name="payment_method"><option value="pay_at_property">Pay at property</option></select>${identity}<input id="redeem-points" value="0"><button id="apply-points" type="button"></button><p id="loyalty-status"></p><button id="submit-booking">Book</button></form><form id="promo"><input name="promo_code"></form><div id="addons"></div><div id="summary"></div><div id="totals"></div>`);
    try {
      f.window.sessionStorage.setItem("booking-cart:test-hotel", JSON.stringify({ attempt_id: "fixture-attempt", check_in: "2026-12-25", check_out: "2026-12-27", rooms: [{ room_type_id: "room", room_type_name: "Deluxe", rate_plan_name: "Standard", guests: 2, children: 0 }] }));
      await f.window.eval(source);
      const button = f.window.document.querySelector<HTMLButtonElement>("#submit-booking")!;
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      f.window.document.querySelector("#guest")!.dispatchEvent(new f.window.Event("submit", { bubbles: true, cancelable: true }));
      f.releaseSession();
      // The failed fixture response keeps the page local and exposes submission.
      await vi.waitFor(() => expect(f.window.document.querySelector("#notice")!.textContent).toBe("Booking request received by fixture"));
      const request = f.requests.find((r) => r.path.endsWith("/bookings"))!;
      expect(request.body.guest).toMatchObject({ first_name: "Native", last_name: "Guest", email: "guest@example.com" });
      expect(request.body.expected_total).toBe(2360);
      expect(request.body.special_requests).toBe("Late arrival");
    } finally { f.dom.window.close(); }
  });

  it("retains cancellation lookup while waiting for the browser session", async () => {
    const f = fixture("cancel", `<form id="cancel-lookup"><input name="booking_number" value="BK123"><input name="email" value="guest@example.com"></form>${identity}<button id="cancel-confirm" hidden></button><div id="cancel-details"></div>`);
    try {
      await f.window.eval(source);
      f.window.document.querySelector("#cancel-lookup")!.dispatchEvent(new f.window.Event("submit", { bubbles: true, cancelable: true }));
      f.releaseSession();
      const confirm = f.window.document.querySelector<HTMLButtonElement>("#cancel-confirm")!;
      await vi.waitFor(() => expect(confirm.hidden).toBe(false));
      const lookup = f.requests.find((r) => r.path.endsWith("/bookings/cancel-request"))!;
      expect(lookup.body).toEqual({ booking_number: "BK123", email: "guest@example.com" });
      confirm.click();
      await vi.waitFor(() => expect(f.window.document.querySelector("#notice")!.textContent).toBe("Cancellation recorded"));
    } finally { f.dom.window.close(); }
  });
});
