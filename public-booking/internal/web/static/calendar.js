"use strict";
(async () => {
  await window.BookingPreferences?.ready;
  const form = document.getElementById("search");
  if (!form) return;
  const checkIn = form.elements.check_in,
    checkOut = form.elements.check_out;
  const minimum = Math.max(1, Number(document.body.dataset.minNights) || 1);
  function after(date, nights) {
    const value = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(value.getTime())) return "";
    value.setUTCDate(value.getUTCDate() + nights);
    return value.toISOString().slice(0, 10);
  }
  function syncDates() {
    const earliest = after(checkIn.value, minimum);
    if (!earliest) return;
    checkOut.min = earliest;
    if (!checkOut.value || checkOut.value < earliest) checkOut.value = earliest;
  }
  checkIn.addEventListener("change", syncDates);
  syncDates();
  const preview = document.getElementById("calendar-preview");
  if (!preview) return;
  const month = document.getElementById("calendar-month"),
    grid = document.getElementById("calendar-days"),
    status = document.getElementById("calendar-status");
  const currency = document.body.dataset.currency;
  const money =
    window.BookingPreferences ||
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: /^[A-Z]{3}$/.test(currency) ? currency : "INR",
      maximumFractionDigits: 0,
    });
  let version = 0,
    loaded = "",
    choosingEnd = false;
  async function load() {
    if (!preview.open || loaded === month.value) return;
    const request = ++version;
    status.textContent = "Loading daily availability…";
    grid.replaceChildren();
    try {
      const response = await fetch(
        `/api/v1/public/hotels/${encodeURIComponent(document.body.dataset.hotel)}/calendar?month=${encodeURIComponent(month.value)}`,
        { credentials: "same-origin" },
      );
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.detail || "Calendar unavailable");
      if (request !== version) return;
      for (const [date, value] of Object.entries(result).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        const button = document.createElement("button");
        button.type = "button";
        button.disabled = !value.available;
        button.textContent = `${date.slice(-2)} · ${value.available ? money.format(value.min_price) : "Unavailable"}`;
        if (value.available) {
          button.dataset.amount = String(value.min_price);
          button.dataset.priceLabel = `${date.slice(-2)} · `;
        }
        button.setAttribute(
          "aria-label",
          `${date}: ${value.available ? money.format(value.min_price) + " starting nightly rate" : "unavailable"}`,
        );
        button.addEventListener("click", () => {
          if (choosingEnd && date >= after(checkIn.value, minimum)) {
            checkOut.value = date;
            choosingEnd = false;
            status.textContent =
              "Dates selected. Choose Find rooms to update your results.";
          } else {
            checkIn.value = date;
            syncDates();
            choosingEnd = true;
            status.textContent =
              "Check-in selected. Choose check-out, or adjust it above.";
          }
        });
        grid.append(button);
      }
      loaded = month.value;
      status.textContent =
        "Choose check-in, then check-out. Rates are starting-price previews.";
    } catch (error) {
      if (request === version) status.textContent = error.message;
    }
  }
  preview.addEventListener("toggle", load);
  month.addEventListener("change", load);
})();
