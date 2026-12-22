"use strict";
(() => {
  const body = document.body;
  const base = /^[A-Z]{3}$/.test(body.dataset.currency)
    ? body.dataset.currency
    : "INR";
  const language = document.getElementById("guest-language"),
    selector = document.getElementById("guest-currency");
  const notice = document.getElementById("currency-notice");
  let current = base,
    rates = { [base]: 1 },
    dictionary = {};
  function saved(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  function remember(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* Preferences remain usable without storage. */
    }
  }
  function translate(text) {
    return dictionary[text] || text;
  }
  function format(value) {
    const amount = Number(value);
    const result = new Intl.NumberFormat(
      body.dataset.language === "hi" ? "hi-IN" : "en-IN",
      { style: "currency", currency: current },
    ).format((Number.isFinite(amount) ? amount : 0) * (rates[current] || 1));
    return current === base ? result : `≈ ${result}`;
  }
  function repaint() {
    document.querySelectorAll("[data-amount]").forEach((element) => {
      element.textContent = `${element.dataset.priceLabel || ""}${format(element.dataset.amount)}`;
    });
  }
  async function selectCurrency(target) {
    if (
      !selector ||
      ![...selector.options].some((option) => option.value === target)
    )
      return;
    selector.disabled = true;
    try {
      if (target !== base && !rates[target]) {
        let cached = null;
        try {
          cached = JSON.parse(
            localStorage.getItem(`guest-rates:${base}`) || "null",
          );
        } catch {
          /* Refresh invalid/missing preferences. */
        }
        if (!cached || cached.expires <= Date.now()) {
          const response = await fetch(
            `https://open.er-api.com/v6/latest/${encodeURIComponent(base)}`,
            { credentials: "omit", signal: AbortSignal.timeout(5000) },
          );
          const result = await response.json();
          if (
            !response.ok ||
            result.result !== "success" ||
            result.base_code !== base ||
            !Number.isFinite(result.rates?.[target]) ||
            result.rates[target] <= 0
          )
            throw new Error("Conversion unavailable");
          cached = {
            rates: result.rates,
            expires: Math.min(
              Date.now() + 24 * 3600000,
              Number(result.time_next_update_unix) * 1000 ||
                Date.now() + 3600000,
            ),
          };
          try {
            localStorage.setItem(`guest-rates:${base}`, JSON.stringify(cached));
          } catch {
            /* Rate lookup still works without caching. */
          }
        }
        if (
          !Number.isFinite(cached.rates?.[target]) ||
          cached.rates[target] <= 0
        )
          throw new Error("Conversion unavailable");
        rates = cached.rates;
      }
      current = target;
      selector.value = target;
      remember("guestCurrency", target);
      notice.hidden = target === base;
      if (target !== base) {
        notice.replaceChildren(
          document.createTextNode(
            `Display estimates only. The property charges ${base}. `,
          ),
        );
        const attribution = document.createElement("a");
        attribution.href = "https://www.exchangerate-api.com";
        attribution.textContent = "Rates By Exchange Rate API";
        attribution.target = "_blank";
        attribution.rel = "noopener noreferrer";
        notice.append(attribution);
      }
      repaint();
    } catch {
      current = base;
      selector.value = base;
      notice.hidden = false;
      notice.textContent = `Currency conversion is unavailable. All amounts are shown and charged in ${base}.`;
      repaint();
    } finally {
      selector.disabled = false;
    }
  }
  const ready = (async () => {
    if (body.dataset.language === "hi") {
      try {
        const response = await fetch("/booking-assets/translations.json");
        if (response.ok) dictionary = (await response.json()).hi || {};
      } catch {
        /* Server-rendered labels remain translated. */
      }
    }
    if (selector) {
      if (![...selector.options].some((option) => option.value === base))
        selector.add(new Option(base, base));
      selector.value = base;
      selector.addEventListener("change", () => selectCurrency(selector.value));
      selectCurrency(saved("guestCurrency") || base);
    }
  })();
  if (language) {
    language.value = body.dataset.language === "hi" ? "hi" : "en";
    language.addEventListener("change", () => {
      const value = language.value === "hi" ? "hi" : "en";
      remember("guestLanguage", value);
      document.cookie = `guestLanguage=${value}; Path=/; Max-Age=31536000; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
      location.reload();
    });
  }
  const color = body.dataset.primaryColor;
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(color || "")) {
    body.style.setProperty("--brand", color);
    const hex =
      color.length === 4
        ? [...color.slice(1)].map((c) => c + c).join("")
        : color.slice(1);
    const channels = [0, 2, 4].map((i) => {
      const value = parseInt(hex.slice(i, i + 2), 16) / 255;
      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    });
    const luminance =
      channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    body.style.setProperty(
      "--brand-ink",
      luminance > 0.179 ? "#000000" : "#ffffff",
    );
  }
  window.BookingPreferences = { ready, format, translate };
})();
