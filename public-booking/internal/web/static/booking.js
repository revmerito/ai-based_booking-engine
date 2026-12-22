"use strict";
(async () => {
  await window.BookingPreferences?.ready;
  const root = document.body;
  const slug = root.dataset.hotel;
  const page = root.dataset.page;
  if ((page === "widget" || page === "chain") && window.parent !== window) {
    let parentOrigin = "*";
    try {
      parentOrigin = new URL(document.referrer).origin;
    } catch {
      /* Public size messages contain no guest data. */
    }
    const report = () =>
      window.parent.postMessage(
        {
          type: "WIDGET_HEIGHT",
          height: document.documentElement.scrollHeight,
          baseHeight: document.documentElement.scrollHeight,
        },
        parentOrigin,
      );
    window.parent.postMessage({ type: "WIDGET_READY" }, parentOrigin);
    new ResizeObserver(report).observe(document.body);
    report();
  }
  const base = "/api/v1/public/";
  const key = `booking-cart:${slug}`;
  const notice = document.getElementById("notice");
  const money =
    window.BookingPreferences ||
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: /^[A-Z]{3}$/.test(root.dataset.currency)
        ? root.dataset.currency
        : "INR",
    });
  let cart = [],
    claimedOffers = [],
    pendingBooking = null,
    busy = false,
    quote = null;
  const show = (message) => {
    notice.textContent = message;
    notice.hidden = false;
    notice.scrollIntoView({ block: "nearest" });
  };
  const node = (tag, text, className) => {
    const el = document.createElement(tag);
    if (text !== undefined)
      el.textContent =
        tag === "button" || tag === "dt"
          ? window.BookingPreferences?.translate(text) || text
          : text;
    if (className) el.className = className;
    return el;
  };
  const priced = (tag, label, amount, className) => {
    const el = node(tag, undefined, className);
    el.dataset.amount = String(amount);
    el.dataset.priceLabel = label;
    el.textContent = label + money.format(amount);
    return el;
  };
  async function api(path, body, extra = {}) {
    const response = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin",
      headers: {
        ...(body === undefined
          ? {}
          : { "Content-Type": "application/json", "X-Booking-Request": "1" }),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok)
      throw new Error(result.detail || "Request failed. Please try again.");
    return result;
  }
  const ready =
    page === "widget" || page === "chain"
      ? Promise.resolve()
      : api("booking-session");
  ready.catch((error) => show(error.message));
  const proof = document.getElementById("social-proof");
  if (proof && (page === "rooms" || page === "checkout"))
    api(`social-proof/${encodeURIComponent(slug)}`)
      .then((stats) => {
        if (!stats.is_enabled) return;
        if (
          Number.isInteger(stats.bookings_this_month) &&
          stats.bookings_this_month > 0
        )
          proof.append(
            node("span", `${stats.bookings_this_month} bookings this month`),
          );
        if (
          Number.isInteger(stats.review_count) &&
          stats.review_count > 0 &&
          Number.isFinite(stats.avg_rating) &&
          stats.avg_rating >= 0 &&
          stats.avg_rating <= 5
        )
          proof.append(
            node(
              "span",
              `${stats.avg_rating.toFixed(1)} / 5 from ${stats.review_count} guest reviews`,
            ),
          );
        if (
          Number.isFinite(stats.hours_since_last_booking) &&
          stats.hours_since_last_booking >= 0
        )
          proof.append(
            node(
              "span",
              `Last booking ${Math.floor(stats.hours_since_last_booking)} hour(s) ago`,
            ),
          );
        for (const badge of stats.custom_badges || [])
          if (typeof badge.label === "string")
            proof.append(node("span", badge.label));
        proof.hidden = proof.childElementCount === 0;
      })
      .catch(() => {
        /* Optional badges are omitted when verified statistics are unavailable. */
      });
  function readStored(name) {
    try {
      return JSON.parse(sessionStorage.getItem(name) || "null");
    } catch {
      return null;
    }
  }
  function save(name, value) {
    try {
      sessionStorage.setItem(name, JSON.stringify(value));
    } catch {
      throw new Error(
        "Browser storage is unavailable. Enable session storage to book.",
      );
    }
  }
  const search = new URLSearchParams(location.search);
  const inDate = search.get("check_in"),
    outDate = search.get("check_out");
  function emailProof(getEmail, afterVerification) {
    const send = document.getElementById("send-code");
    const verify = document.getElementById("verify-code");
    const status = document.getElementById("identity-status");
    send.addEventListener("click", async () => {
      send.disabled = true;
      try {
        await ready;
        await api("guest/request-code", {
          hotel_id: slug,
          email: getEmail().trim(),
        });
        status.textContent = "Verification code sent. Check your email.";
      } catch (error) {
        status.textContent = error.message;
      } finally {
        send.disabled = false;
      }
    });
    verify.addEventListener("click", async () => {
      verify.disabled = true;
      try {
        await ready;
        const email = getEmail().trim();
        await api("guest/verify-code", {
          hotel_id: slug,
          email,
          code: document.getElementById("identity-code").value.trim(),
        });
        status.textContent = "Email verified.";
        await afterVerification(email);
      } catch (error) {
        status.textContent = error.message;
      } finally {
        verify.disabled = false;
      }
    });
  }
  function loadCart() {
    let stored = readStored(key);
    if (page === "checkout") {
      const pending = readStored("pending_booking_state");
      if (
        pending?.hotel_slug === slug &&
        Array.isArray(pending.rooms) &&
        pending.rooms.length > 0 &&
        pending.rooms.length <= 20
      ) {
        const count = pending.rooms.length;
        stored = {
          attempt_id: crypto.randomUUID(),
          hotel_slug: slug,
          check_in: pending.checkInDate,
          check_out: pending.checkOutDate,
          source: "ai_agent",
          rooms: pending.rooms.map((r, i) => {
            const rate = r.rate_options?.[0] || {};
            const adults = Number(pending.adults || pending.guests || 2),
              children = Number(pending.children || 0);
            return {
              room_type_id: String(r.id),
              room_type_name: r.name,
              rate_plan_id: rate.id || "",
              rate_plan_name: rate.name || "",
              guests: Math.max(
                1,
                Math.floor(adults / count) + (i < adults % count ? 1 : 0),
              ),
              children:
                Math.floor(children / count) + (i < children % count ? 1 : 0),
              price_per_night: rate.price_per_night || 0,
              total_price: rate.total_price || 0,
            };
          }),
        };
        save(key, stored);
        stored.guest_prefill = pending.guest_prefill || pending.guest_info;
        sessionStorage.removeItem("pending_booking_state");
      }
    }
    if (stored && Array.isArray(stored.rooms) && stored.rooms.length <= 20) {
      cart = stored.rooms;
      if (!stored.attempt_id) {
        stored.attempt_id = crypto.randomUUID();
        save(key, stored);
      }
    }
    if (Array.isArray(stored?.claimed_offer_ids))
      claimedOffers = stored.claimed_offer_ids
        .filter((id) => typeof id === "string")
        .slice(0, 50);
    return stored;
  }
  function renderCart() {
    const host = document.getElementById("cart");
    if (!host) return;
    host.replaceChildren();
    if (!cart.length)
      host.append(node("p", "Choose a room and rate to begin."));
    cart.forEach((item, index) => {
      const row = node("div", undefined, "cart-item");
      row.append(
        node("strong", item.room_type_name),
        priced(
          "p",
          `${item.rate_plan_name} · ${item.guests} adult(s), ${item.children} child(ren) · `,
          item.total_price,
        ),
      );
      const remove = node("button", "Remove");
      remove.type = "button";
      remove.addEventListener("click", () => {
        cart.splice(index, 1);
        persistCart();
        renderCart();
      });
      row.append(remove);
      host.append(row);
    });
  }
  function persistCart() {
    save(key, {
      attempt_id: crypto.randomUUID(),
      hotel_slug: slug,
      check_in: inDate,
      check_out: outDate,
      rooms: cart,
      claimed_offer_ids: claimedOffers,
    });
  }
  if (page === "rooms") {
    const stored = loadCart();
    if (!stored || stored.check_in !== inDate || stored.check_out !== outDate) {
      cart = [];
      claimedOffers = [];
    }
    document.querySelectorAll(".claim-offer").forEach((button) => {
      const sync = () => {
        const claimed = claimedOffers.includes(button.dataset.offer);
        button.setAttribute("aria-pressed", String(claimed));
        button.textContent = claimed ? "Remove claim" : "Claim offer";
      };
      sync();
      button.addEventListener("click", () => {
        const id = button.dataset.offer;
        claimedOffers = claimedOffers.includes(id)
          ? claimedOffers.filter((value) => value !== id)
          : [...claimedOffers, id];
        persistCart();
        sync();
      });
    });
    renderCart();
    document.querySelectorAll(".add-room").forEach((button) =>
      button.addEventListener("click", () => {
        try {
          if (cart.length >= 20)
            throw new Error("A booking supports up to 20 rooms.");
          const d = button.dataset;
          if (
            cart.filter((r) => r.room_type_id === d.room).length >=
            Number(d.available)
          )
            throw new Error("No more rooms of this type are available.");
          const count = Math.max(1, Number(search.get("rooms") || 1));
          const index = cart.length % count,
            totalAdults = Number(search.get("adults") || 2),
            totalChildren = Number(search.get("children") || 0);
          const guests = Math.max(
              1,
              Math.floor(totalAdults / count) +
                (index < totalAdults % count ? 1 : 0),
            ),
            children =
              Math.floor(totalChildren / count) +
              (index < totalChildren % count ? 1 : 0);
          cart.push({
            room_type_id: d.room,
            room_type_name: d.name,
            rate_plan_id: d.plan,
            rate_plan_name: d.planName,
            guests,
            children,
            total_price: Number(d.price),
            price_per_night: Number(d.nightly),
          });
          persistCart();
          renderCart();
        } catch (error) {
          show(error.message);
        }
      }),
    );
    document.getElementById("checkout").addEventListener("click", () => {
      if (!cart.length) {
        show("Choose at least one room.");
        return;
      }
      location.assign(`/book/${encodeURIComponent(slug)}/checkout`);
    });
  }
  document
    .getElementById("chain-search")
    ?.addEventListener("submit", (event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const hotel = data.get("hotel");
      data.delete("hotel");
      window.open(
        `/book/${encodeURIComponent(hotel)}/rooms?${new URLSearchParams(data)}`,
        "_blank",
        "noopener",
      );
    });
  document.getElementById("search")?.addEventListener("submit", (event) => {
    const data = new FormData(event.currentTarget);
    if (String(data.get("check_out")) <= String(data.get("check_in"))) {
      event.preventDefault();
      show("Check-out must be after check-in.");
    }
  });
  async function payment(booking) {
    const order = await api("razorpay/create-order", { receipt: booking.id });
    if (!window.Razorpay)
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://checkout.razorpay.com/v1/checkout.js";
        script.onload = resolve;
        script.onerror = () =>
          reject(
            new Error(
              "Payment checkout could not load. Retry from your booking details.",
            ),
          );
        document.head.append(script);
      });
    await new Promise((resolve, reject) => {
      const checkout = new window.Razorpay({
        key: order.key_id,
        amount: order.amount,
        currency: order.currency,
        order_id: order.id,
        name:
          document.querySelector(".property h1")?.textContent ||
          "Hotel booking",
        description: booking.booking_number,
        prefill: {
          name: `${booking.guest?.first_name || ""} ${booking.guest?.last_name || ""}`,
          email: booking.guest?.email || "",
          contact: booking.guest?.phone || "",
        },
        handler: async (response) => {
          try {
            await api("razorpay/verify", {
              booking_id: booking.id,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            });
            resolve();
          } catch (error) {
            reject(
              new Error(
                `Payment confirmation pending: ${error.message}. Check booking details before paying again.`,
              ),
            );
          }
        },
        modal: {
          ondismiss: () =>
            reject(
              new Error(
                "Payment was closed. Your pending booking can be resumed from its details.",
              ),
            ),
        },
      });
      checkout.open();
    });
  }
  if (page === "checkout") {
    const stored = loadCart();
    if (!stored || !cart.length) {
      show("Your cart is empty. Return to rooms to choose your stay.");
      document.getElementById("submit-booking").disabled = true;
      return;
    }
    let selectedAddons = [],
      promo = "",
      quoteVersion = 0;
    const makeRequest = () => ({
      hotel_slug: slug,
      check_in: stored.check_in,
      check_out: stored.check_out,
      rooms: cart,
      addons: selectedAddons,
      promo_code: promo,
      source: stored.source || "",
      claimed_offer_ids: claimedOffers,
      guest: {
        email: document.querySelector('#guest [name="email"]').value.trim(),
      },
      redeem_points: Number(
        document.getElementById("redeem-points").value || 0,
      ),
    });
    if (stored.guest_prefill)
      for (const [field, legacy] of [
        ["first_name", "firstName"],
        ["last_name", "lastName"],
        ["email", "email"],
        ["phone", "phone"],
      ]) {
        const input = document.querySelector(`#guest [name="${field}"]`);
        if (input && typeof stored.guest_prefill[legacy] === "string")
          input.value = stored.guest_prefill[legacy];
      }
    const host = document.getElementById("summary");
    cart.forEach((r) =>
      host.append(node("p", `${r.room_type_name} · ${r.rate_plan_name}`)),
    );
    host.append(node("p", `${stored.check_in} → ${stored.check_out}`));
    const submit = document.getElementById("submit-booking");
    submit.disabled = true;
    async function refreshQuote() {
      const version = ++quoteVersion;
      submit.disabled = true;
      try {
        const result = await api("quotes", makeRequest());
        if (version !== quoteVersion) return;
        quote = result;
        const totals = document.getElementById("totals");
        totals.replaceChildren(
          priced("p", "Subtotal: ", result.subtotal_amount),
          priced("p", "Tax: ", result.tax_amount),
          priced("p", "Discount: ", result.discount_amount),
          priced("p", "Points discount: ", result.points_discount || 0),
          priced("strong", "Total: ", result.total_amount, "amount"),
        );
        submit.disabled = false;
      } catch (error) {
        if (version === quoteVersion) {
          quote = null;
          show(error.message);
        }
      }
    }
    api(`hotels/${encodeURIComponent(slug)}/addons`)
      .then((addons) => {
        const host = document.getElementById("addons");
        addons.forEach((addon) => {
          const label = node("label", undefined, "check"),
            checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          label.append(
            checkbox,
            priced("span", `${addon.name} · `, addon.price),
          );
          checkbox.addEventListener("change", () => {
            selectedAddons = checkbox.checked
              ? [
                  ...selectedAddons,
                  { id: addon.id, name: addon.name, price: addon.price },
                ]
              : selectedAddons.filter((a) => a.id !== addon.id);
            refreshQuote();
          });
          host.append(label);
        });
      })
      .catch((error) => show(error.message));
    document.getElementById("promo").addEventListener("submit", (event) => {
      event.preventDefault();
      promo = String(
        new FormData(event.currentTarget).get("promo_code") || "",
      ).trim();
      refreshQuote();
    });
    const emailInput = document.querySelector('#guest [name="email"]');
    const pointsInput = document.getElementById("redeem-points");
    const pointsButton = document.getElementById("apply-points");
    emailProof(
      () => emailInput.value,
      async (email) => {
        const wallet = await api("loyalty-check", { hotel_id: slug, email });
        pointsInput.max = String(wallet.points_balance);
        pointsInput.disabled =
          !wallet.points_enabled || wallet.points_balance <= 0;
        pointsButton.disabled = pointsInput.disabled;
        document.getElementById("points-balance").textContent =
          `Available points: ${wallet.points_balance}`;
        if (wallet.reward_coupon) {
          const coupon = wallet.reward_coupon;
          const claim = node("button", `Apply reward code ${coupon.code}`);
          claim.type = "button";
          claim.addEventListener("click", () => {
            promo = coupon.code;
            document.querySelector('#promo [name="promo_code"]').value = promo;
            refreshQuote();
          });
          document.getElementById("points-balance").append(node("br"), claim);
        }
      },
    );
    emailInput.addEventListener("change", () => {
      pointsInput.value = "0";
      pointsInput.max = "0";
      pointsInput.disabled = true;
      pointsButton.disabled = true;
      document.getElementById("points-balance").textContent =
        "Verify your email to see available loyalty points.";
      document.getElementById("identity-status").textContent = "";
      refreshQuote();
    });
    pointsButton.addEventListener("click", () => {
      if (pointsInput.reportValidity()) refreshQuote();
    });
    const attemptKey = `booking-attempt:${slug}:${stored.attempt_id}`;
    document
      .getElementById("guest")
      .addEventListener("submit", async (event) => {
        event.preventDefault();
        if (busy || !quote) return;
        const form = new FormData(event.currentTarget);
        busy = true;
        submit.disabled = true;
        try {
          await ready;
          const request = {
            ...makeRequest(),
            expected_total: quote.total_amount,
            guest: {
              first_name: form.get("first_name"),
              last_name: form.get("last_name"),
              email: form.get("email"),
              phone: form.get("phone"),
            },
            special_requests: form.get("special_requests"),
            payment_method: form.get("payment_method"),
          };
          if (!pendingBooking) {
            const bytes = await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(JSON.stringify(request)),
            );
            const fingerprint = Array.from(new Uint8Array(bytes), (n) =>
              n.toString(16).padStart(2, "0"),
            ).join("");
            let attempt = readStored(attemptKey);
            if (!attempt || attempt.fingerprint !== fingerprint) {
              attempt = { key: crypto.randomUUID(), fingerprint };
              save(attemptKey, attempt);
            }
            pendingBooking = await api("bookings", request, {
              "Idempotency-Key": attempt.key,
            });
            save(`last-booking:${slug}`, pendingBooking.id);
          }
          if (
            pendingBooking.status === "pending" &&
            request.payment_method === "online"
          )
            await payment(pendingBooking);
          sessionStorage.removeItem(key);
          sessionStorage.removeItem(attemptKey);
          location.assign(
            `/book/${encodeURIComponent(slug)}/confirmation?id=${encodeURIComponent(pendingBooking.id)}`,
          );
        } catch (error) {
          show(error.message);
          if (pendingBooking) {
            const link = node("a", "View or resume your booking");
            link.href = `/book/${encodeURIComponent(slug)}/confirmation?id=${encodeURIComponent(pendingBooking.id)}`;
            notice.append(node("br"), link);
          }
        } finally {
          busy = false;
          submit.disabled = false;
        }
      });
    refreshQuote();
  }
  if (page === "confirmation") {
    const id = search.get("id") || readStored(`last-booking:${slug}`),
      host = document.getElementById("confirmation");
    async function refresh() {
      await ready;
      if (!id) throw new Error("No booking reference was provided.");
      const booking = await api(`bookings/${encodeURIComponent(id)}`);
      host.replaceChildren();
      const dl = node("dl");
      for (const [label, value] of [
        ["Reference", booking.booking_number],
        ["Status", booking.status],
        ["Check-in", booking.check_in],
        ["Check-out", booking.check_out],
        ["Guest", `${booking.guest.first_name} ${booking.guest.last_name}`],
        ["Total", booking.total_amount],
        ["Paid", booking.paid_amount],
      ])
        dl.append(
          node("dt", label),
          typeof value === "number"
            ? priced("dd", "", value)
            : node("dd", value),
        );
      host.append(dl);
      const holdExpired =
        booking.expires_at && Date.parse(booking.expires_at) <= Date.now();
      if (booking.status === "pending" && booking.expires_at) {
        host.append(
          node(
            "p",
            holdExpired
              ? "The payment hold is being reconciled. Check the booking status before starting another payment."
              : `Payment hold ends ${new Date(booking.expires_at).toLocaleString()} (your local time).`,
          ),
        );
      }
      booking.rooms.forEach((r) =>
        host.append(
          node("p", `${r.room_type_name} · ${r.rate_plan_name}`),
          node("p", r.cancellation_policy),
        ),
      );
      const retry = document.getElementById("retry-payment");
      retry.hidden = booking.status !== "pending" || holdExpired;
      retry.onclick = async () => {
        retry.disabled = true;
        try {
          await payment(booking);
          await refresh();
        } catch (error) {
          show(error.message);
        } finally {
          retry.disabled = false;
        }
      };
    }
    refresh().catch((error) => {
      host.textContent = error.message;
    });
    document
      .getElementById("print")
      .addEventListener("click", () => window.print());
  }
  if (page === "cancel") {
    let lookup = null;
    const confirm = document.getElementById("cancel-confirm");
    emailProof(
      () => document.querySelector('#cancel-lookup [name="email"]').value,
      async () => {
        document.getElementById("identity-status").textContent =
          "Email verified. You can now review your booking.";
      },
    );
    document
      .getElementById("cancel-lookup")
      .addEventListener("submit", async (event) => {
        event.preventDefault();
        if (busy) return;
        const form = new FormData(event.currentTarget);
        busy = true;
        confirm.hidden = true;
        try {
          await ready;
          lookup = Object.fromEntries(form);
          const details = await api("bookings/cancel-request", lookup);
          const host = document.getElementById("cancel-details");
          host.replaceChildren(
            node("p", `Booking: ${details.booking_number} · ${details.status}`),
            priced("p", "Cancellation fee: ", details.potential_fee),
            priced("p", "Potential refund: ", details.potential_refund),
            node("p", "Refunds remain pending until processed."),
          );
          confirm.hidden = !["pending", "confirmed"].includes(details.status);
        } catch (error) {
          show(error.message);
        } finally {
          busy = false;
        }
      });
    confirm.addEventListener("click", async () => {
      if (!lookup || busy) return;
      busy = true;
      confirm.disabled = true;
      try {
        const result = await api("bookings/cancel-confirm", lookup);
        show(result.message || `Booking status: ${result.status}`);
        confirm.hidden = true;
      } catch (error) {
        show(error.message);
      } finally {
        busy = false;
        confirm.disabled = false;
      }
    });
  }
})();
