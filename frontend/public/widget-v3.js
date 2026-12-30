(function (window, document) {
    'use strict';

    // Loader ka origin uske apne <script src> se nikaalte hain — hotelier agar
    // frontendUrl pass karna bhool jaye to bhi widget sahi host se load hota hai
    var SCRIPT_ORIGIN = (function () {
        try {
            var src = document.currentScript && document.currentScript.src;
            return src ? new URL(src).origin : null;
        } catch (e) {
            return null;
        }
    })();

    var booted = false;

    function init(config) {
        config = config || {};
        var container = document.getElementById('hotelier-booking-widget');

        var hotelSlug = config.hotelSlug
            || (container && container.getAttribute('data-hotel-slug'))
            || null;
        // A brand with several hotels: the bar and the chat start with a hotel picker.
        var chainSlug = config.chainSlug
            || (container && container.getAttribute('data-chain-slug'))
            || null;
        var frontendUrl = config.frontendUrl || SCRIPT_ORIGIN || window.location.origin;
        var widgetLayout = config.widgetLayout
            || (container && container.getAttribute('data-widget-layout'))
            || 'modern';
        var primaryColor = sanitizeColor(
            config.primaryColor || (container && container.getAttribute('data-color'))
        );

        if (!hotelSlug && !chainSlug) {
            console.error('Hotelier Widget: missing hotel slug — pass init({ hotelSlug }) or init({ chainSlug }), or set data-hotel-slug / data-chain-slug on #hotelier-booking-widget');
            return;
        }
        if (booted) return;
        booted = true;

        var widgetOrigin;
        try {
            widgetOrigin = new URL(frontendUrl).origin;
        } catch (e) {
            widgetOrigin = window.location.origin;
        }

        // Connection warm-up: iframe document + API dono ke TLS handshakes
        // host page parse hote hi shuru ho jate hain
        preconnect(frontendUrl, false);
        if (config.apiUrl) {
            try { preconnect(new URL(config.apiUrl).origin, true); } catch (e) { /* invalid apiUrl — skip */ }
        }

        injectLoaderStyles();

        if (container) {
            renderWidget(container, bookPath(hotelSlug, chainSlug), !!chainSlug, frontendUrl, widgetOrigin, widgetLayout);
        } else {
            console.warn('Hotelier Widget: #hotelier-booking-widget container not found — booking bar skipped, chat widget only');
        }

        renderChatWidget(bookPath(hotelSlug, chainSlug), frontendUrl, widgetOrigin, primaryColor);
    }

    function bookPath(hotelSlug, chainSlug) {
        return chainSlug ? '/book/chain/' + encodeURIComponent(chainSlug) : '/book/' + encodeURIComponent(hotelSlug);
    }

    // Chat without the search bar (chat-loader.js).
    function initChat(config) {
        config = config || {};
        if (!config.hotelSlug && !config.chainSlug) return;
        var frontendUrl = config.frontendUrl || SCRIPT_ORIGIN || window.location.origin;
        var origin;
        try { origin = new URL(frontendUrl).origin; } catch (e) { origin = window.location.origin; }
        injectLoaderStyles();
        renderChatWidget(bookPath(config.hotelSlug, config.chainSlug), frontendUrl, origin, sanitizeColor(config.primaryColor));
    }

    // Space a floating search bar takes at the bottom; the chat sits above it.
    var floatingSpace = 0;
    var onFloatingChange = null;
    function setFloatingSpace(px) {
        if (px === floatingSpace) return;
        floatingSpace = px;
        if (onFloatingChange) onFloatingChange();
    }

    function sanitizeColor(col) {
        return (col && /^#[0-9a-fA-F]{3,8}$/.test(col)) ? col : '#334155';
    }

    function preconnect(href, crossOrigin) {
        try {
            if (document.querySelector('link[rel="preconnect"][href="' + href + '"]')) return;
            var link = document.createElement('link');
            link.rel = 'preconnect';
            link.href = href;
            if (crossOrigin) link.crossOrigin = 'anonymous';
            (document.head || document.documentElement).appendChild(link);
        } catch (e) { /* best effort */ }
    }

    function injectLoaderStyles() {
        if (document.getElementById('hotelier-widget-loader-css')) return;
        var style = document.createElement('style');
        style.id = 'hotelier-widget-loader-css';
        style.textContent =
            '@keyframes hotelier-shimmer{0%{background-position:-600px 0}100%{background-position:600px 0}}' +
            '.hotelier-skeleton-line{background:linear-gradient(90deg,#eef2f7 25%,#f8fafc 37%,#eef2f7 63%);background-size:600px 100%;animation:hotelier-shimmer 1.3s ease-in-out infinite;border-radius:12px;}' +
            '@media (max-width:768px){.hotelier-chat-skel-text{display:none !important}}';
        (document.head || document.documentElement).appendChild(style);
    }

    // Booking bar ka instant skeleton — real iframe ready hone tak host page pe
    // widget "pehle se loaded" feel deta hai
    function buildSkeleton(barHeight) {
        var skel = document.createElement('div');
        skel.style.cssText =
            'position:absolute;top:8px;left:8px;right:8px;height:' + Math.max(barHeight - 16, 56) + 'px;' +
            'background:#fff;border:1px solid rgba(15,23,42,.06);border-radius:24px;' +
            'box-shadow:0 18px 45px -18px rgba(15,23,42,.18);' +
            'display:flex;align-items:center;gap:12px;padding:0 20px;box-sizing:border-box;' +
            'transition:opacity .3s ease;overflow:hidden;';
        for (var i = 0; i < 3; i++) {
            var line = document.createElement('div');
            line.className = 'hotelier-skeleton-line';
            line.style.cssText = (i === 2 ? 'flex:0 0 120px;' : 'flex:1;') + 'height:44px;max-height:60%;';
            skel.appendChild(line);
        }
        return skel;
    }

    function renderWidget(container, path, isChain, frontendUrl, widgetOrigin, widgetLayout) {
        if (container.getAttribute('data-hotelier-widget-ready') === '1') return;
        container.setAttribute('data-hotelier-widget-ready', '1');

        // Pehle paint ke liye layout-wise approximate height; iframe baad mein
        // apni asli content height (WIDGET_HEIGHT) bhejta rehta hai
        // FAR = compact rate badge, no calendar — stays 72 px always
        var barHeight = widgetLayout === 'classic' ? 360 : widgetLayout === 'minimal' ? 85 : widgetLayout === 'far' ? 72 : 110;
        // Start close to the real height, so the page below doesn't jump on load:
        // phones stack the fields, a chain adds the brand line and the hotel field.
        var narrow = container.getBoundingClientRect().width < 640;
        if (widgetLayout !== 'far' && widgetLayout !== 'classic') {
            if (narrow) barHeight = isChain ? 365 : 264;
            else if (isChain) barHeight = 160;
        }
        // Provisional height while the calendar overlay opens, before the iframe
        // posts its real content height. Sized to fit a 2-month calendar + price
        // legend so the bottom rows aren't briefly clipped on open. Capped to the
        // viewport later via viewportCap().
        var provisionalOpenHeight = widgetLayout === 'classic' ? 860 : 680;

        // Sirf apne container ko style karte hain. Host page ke parent elements
        // ko KABHI mutate nahi karna — purane z-index/overflow hacks hotelier
        // sites ke sliders/sticky headers tod dete the.
        container.style.setProperty('position', 'relative', 'important');
        container.style.setProperty('display', 'block', 'important');
        container.style.setProperty('height', 'auto', 'important');
        container.style.setProperty('overflow', 'visible', 'important');

        var spacer = document.createElement('div');
        spacer.style.cssText = 'display:block;width:100%;height:' + barHeight + 'px;transition:height .2s ease;';

        var skeleton = buildSkeleton(barHeight);

        var iframe = document.createElement('iframe');
        iframe.src = frontendUrl + path + '/widget' + (isChain ? '?loader=1' : '');
        iframe.title = 'Hotel Booking Search';
        iframe.loading = 'eager';
        iframe.setAttribute('fetchpriority', 'high');
        iframe.setAttribute('allowtransparency', 'true');
        // Isolate the widget from the host page. The widget runs on OUR own
        // (cross-origin) frontend, so allow-same-origin scopes to our origin and
        // grants NO access to the hotelier's page. No allow-top-navigation, so a
        // compromised widget can never hijack the host site. Popups (the booking
        // tab) are allowed to escape the sandbox so checkout/payments work.
        iframe.setAttribute(
            'sandbox',
            'allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-storage-access-by-user-activation'
        );
        iframe.scrolling = 'no';
        iframe.style.cssText =
            'position:absolute;top:0;left:0;width:100%;height:' + barHeight + 'px;' +
            'border:none;z-index:9999;background:transparent;color-scheme:normal;overflow:hidden;' +
            'opacity:0;transition:opacity .3s ease,height .2s ease;';

        container.innerHTML = '';
        container.appendChild(spacer);
        container.appendChild(skeleton);
        container.appendChild(iframe);

        var overlayOpen = false;
        var contentHeight = barHeight;
        var revealed = false;

        function reveal() {
            if (revealed) return;
            revealed = true;
            iframe.style.opacity = '1';
            skeleton.style.opacity = '0';
            setTimeout(function () {
                if (skeleton.parentNode) skeleton.parentNode.removeChild(skeleton);
            }, 350);
        }

        // The app posts WIDGET_READY as soon as React paints (see handler below),
        // which reveals instantly. This timer is only a safety net for old builds
        // that don't send the signal. We wait 4000ms so we don't accidentally
        // destroy the skeleton before React finishes its API fetches.
        iframe.addEventListener('load', function () {
            setTimeout(reveal, 4000);
        });

        // "Floating" layout: the bar is pinned to the bottom of the guest's screen.
        // Phones keep it inline, where the stacked fields would cover the page.
        var wantsFloating = false;
        var floating = false;
        var disabled = false;
        function applyFloating() {
            var next = wantsFloating && window.innerWidth > 768;
            if (next !== floating) {
                floating = next;
                iframe.style.position = floating ? 'fixed' : 'absolute';
                iframe.style.top = floating ? 'auto' : '0';
                iframe.style.bottom = floating ? '0' : 'auto';
                iframe.style.zIndex = '9999';
                if (!floating) {
                    iframe.style.left = '0';
                    iframe.style.width = '100%';
                    setFloatingSpace(0);
                    applyHeights();
                }
            }
            if (!floating) return;
            // Open pickers need the whole screen; closed, stay small so the
            // host page keeps its clicks.
            var width = Math.min(window.innerWidth, isChain ? 1200 : 944);
            spacer.style.height = '0px';
            iframe.style.zIndex = overlayOpen ? '2147483647' : '9999';
            iframe.style.width = overlayOpen ? '100%' : width + 'px';
            iframe.style.left = overlayOpen ? '0' : (document.documentElement.clientWidth - width) / 2 + 'px';
            iframe.style.height = (overlayOpen ? window.innerHeight : barHeight) + 'px';
            setFloatingSpace(barHeight);
        }
        window.addEventListener('resize', applyFloating);

        function viewportCap(topPx) {
            return Math.max(window.innerHeight - topPx - 12, 200);
        }

        function applyHeights() {
            if (sheetOpen) {
                spacer.style.height = barHeight + 'px';
                return; // iframe is pinned full-screen while the sheet is open
            }
            if (overlayOpen) {
                var top = parseFloat(iframe.style.top) || 0;
                iframe.style.height = (settling ? contentHeight : Math.min(contentHeight, viewportCap(top))) + 'px';
                // Spacer stays at its natural bar height so host page layout doesn't jump
                spacer.style.height = barHeight + 'px';
            } else {
                iframe.style.height = contentHeight + 'px';
                spacer.style.height = barHeight + 'px'; // Fix: spacer never blindly follows overlay height!
            }
        }

        function syncOverlayPosition() {
            var rect = spacer.getBoundingClientRect();
            iframe.style.top = rect.top + 'px';
            iframe.style.left = rect.left + 'px';
            iframe.style.width = rect.width + 'px';
            applyHeights();
        }

        // A bar low on the screen leaves no room under it for the open picker:
        // scroll the page up just enough. Until that is done the iframe keeps its
        // full height, so the picker inside is laid out (and measured) unclipped.
        var settling = false, settleTimer;
        function settle() {
            settling = true;
            clearTimeout(settleTimer);
            settleTimer = setTimeout(function () {
                settling = false;
                if (overlayOpen && !sheetOpen && !floating) applyHeights();
            }, 1000);
        }
        function bringIntoView() {
            var needed = Math.min(contentHeight, window.innerHeight - 24);
            var hidden = spacer.getBoundingClientRect().top + needed + 12 - window.innerHeight;
            if (hidden > 0) window.scrollBy({ top: hidden, behavior: 'smooth' });
        }

        // Phone date picker: the iframe covers the whole viewport so the
        // bottom sheet inside it gets the full screen, and the host page
        // behind it doesn't scroll.
        var sheetOpen = false;
        var savedHtmlOverflow = '';
        var savedBodyOverflow = '';
        function pinFullScreen() {
            iframe.style.top = '0';
            iframe.style.left = '0';
            iframe.style.width = '100%';
            iframe.style.height = window.innerHeight + 'px';
        }
        function setSheet(open) {
            if (open === sheetOpen) return;
            sheetOpen = open;
            if (open) {
                savedHtmlOverflow = document.documentElement.style.overflow;
                savedBodyOverflow = document.body.style.overflow;
                document.documentElement.style.overflow = 'hidden';
                document.body.style.overflow = 'hidden';
                iframe.style.position = 'fixed';
                iframe.style.zIndex = '2147483647';
                pinFullScreen();
                window.addEventListener('resize', pinFullScreen);
            } else {
                window.removeEventListener('resize', pinFullScreen);
                document.documentElement.style.overflow = savedHtmlOverflow;
                document.body.style.overflow = savedBodyOverflow;
            }
        }

        function setOverlay(open) {
            if (open === overlayOpen) return;
            overlayOpen = open;
            if (open) {
                // Calendar/guest picker khulne par iframe viewport-fixed ho jata
                // hai: host ke overflow:hidden ya stacking context se bahar nikal
                // jata hai bina host page ki ek bhi style chhede
                iframe.style.position = 'fixed';
                iframe.style.zIndex = '2147483647';
                contentHeight = Math.max(contentHeight, provisionalOpenHeight);
                settle();
                syncOverlayPosition();
                window.addEventListener('scroll', syncOverlayPosition, true);
                window.addEventListener('resize', syncOverlayPosition);
            } else {
                settling = false;
                window.removeEventListener('scroll', syncOverlayPosition, true);
                window.removeEventListener('resize', syncOverlayPosition);
                iframe.style.position = 'absolute';
                iframe.style.top = '0';
                iframe.style.left = '0';
                iframe.style.width = '100%';
                iframe.style.zIndex = '9999';
                applyHeights();
            }
        }

        window.addEventListener('message', function (event) {
            // Sirf apne hi iframe ke messages — host page ke doosre iframes
            // (ads/analytics) widget ko control nahi kar sakte
            if (event.origin !== widgetOrigin || event.source !== iframe.contentWindow) return;
            var data = event.data;
            if (!data || typeof data !== 'object' || disabled) return;

            if (data.type === 'WIDGET_DISABLED') {
                // The hotel turned the widget off: leave no gap on the page.
                disabled = true;
                wantsFloating = false;
                applyFloating();
                container.innerHTML = '';
            } else if (data.type === 'WIDGET_READY') {
                reveal();
                if (data.layout) {
                    wantsFloating = data.layout === 'floating';
                    applyFloating();
                }
            } else if (data.type === 'WIDGET_HEIGHT') {
                if (floating && overlayOpen) return; // already full screen
                var h = Number(data.height);
                var bh = Number(data.baseHeight) || h; // Fallback for older widget builds
                if (isFinite(h) && h > 40 && h < 4000) {
                    contentHeight = Math.ceil(h);
                    barHeight = Math.ceil(bh);
                    if (floating) applyFloating(); else applyHeights();
                    if (overlayOpen && settling && !sheetOpen && !floating) bringIntoView();
                }
            } else if (data.type === 'RESIZE_OVERLAY') {
                reveal();
                if (floating) {
                    overlayOpen = !!data.open;
                    applyFloating();
                    return;
                }
                var wantSheet = !!data.open && !!data.sheet;
                if (!wantSheet && sheetOpen) {
                    setSheet(false);
                    overlayOpen = true; // force setOverlay(false) below to restore inline layout
                }
                if (wantSheet) {
                    overlayOpen = true;
                    setSheet(true);
                } else {
                    setOverlay(!!data.open);
                }
            }
        });
    }

    function renderChatWidget(path, frontendUrl, widgetOrigin, primaryColor) {
        if (!document.body) {
            // Script <head> mein async load hua aur body abhi parse nahi hui
            document.addEventListener('DOMContentLoaded', function () {
                renderChatWidget(path, frontendUrl, widgetOrigin, primaryColor);
            });
            return;
        }
        // Only our own iframe counts: older snippets put a <div> with this id on the page.
        if (document.querySelector('iframe#hotelier-chat-widget') || document.getElementById('hotelier-chat-skeleton')) return;

        var BTN_W = '280px';
        var BTN_H = '76px';

        function isMobileView() { return window.innerWidth <= 768; }
        // Closed launcher is icon-only on phones: keep the (transparent) iframe
        // that small too, or it swallows taps on the host page under it.
        function closedWidth() { return isMobileView() ? '112px' : BTN_W; }
        var chatOpen = false;
        // Near the corner like any chat button, above a floating search bar.
        function bottomFor() { return isMobileView() ? 16 : 32 + floatingSpace; }
        function rightFor() { return isMobileView() ? 10 : 20; }

        // Placeholder pill — host page ke saath hi turant dikh jata hai, real
        // chat iframe peeche idle time mein load hota hai. Position chat iframe
        // ke andar wale button (bottom-4 right-4 = +16px inset) se match karti hai.
        var skel = document.createElement('div');
        skel.id = 'hotelier-chat-skeleton';
        skel.style.cssText =
            'position:fixed;z-index:99998;display:flex;align-items:center;gap:10px;' +
            'background:rgba(255,255,255,.95);border:1px solid #f1f5f9;border-radius:9999px;' +
            'padding:8px 22px 8px 10px;box-shadow:0 8px 30px rgba(0,0,0,.12);' +
            'transition:opacity .3s ease;cursor:default;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;';

        // Neutral chat bubble in the hotel's colour (the real launcher swaps in
        // the hotel's logo once loaded) — no third-party branding, no broken image.
        var icon = document.createElement('div');
        icon.setAttribute('aria-hidden', 'true');
        icon.style.cssText = 'width:40px;height:40px;display:flex;align-items:center;justify-content:center;';
        icon.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="' + primaryColor +
            '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/></svg>';
        skel.appendChild(icon);

        var text = document.createElement('div');
        text.className = 'hotelier-chat-skel-text';
        text.style.cssText = 'display:flex;flex-direction:column;align-items:flex-start;padding-right:6px;';
        var label = document.createElement('span');
        label.textContent = 'LIVE CONCIERGE';
        label.style.cssText = 'font-size:10px;font-weight:700;color:#94a3b8;letter-spacing:.1em;line-height:1;margin-bottom:4px;';
        var headline = document.createElement('span');
        headline.textContent = 'How can I help?';
        headline.style.cssText = 'font-size:15px;font-weight:900;letter-spacing:-.01em;line-height:1;color:' + primaryColor + ';';
        text.appendChild(label);
        text.appendChild(headline);
        skel.appendChild(text);

        function positionFloating() {
            skel.style.bottom = (bottomFor() + 16) + 'px';
            skel.style.right = (rightFor() + 16) + 'px';
        }
        positionFloating();
        document.body.appendChild(skel);

        var chatIframe = null;
        var chatRevealed = false;

        function chatReveal() {
            if (chatRevealed) return;
            chatRevealed = true;
            if (chatIframe) chatIframe.style.opacity = '1';
            skel.style.opacity = '0';
            setTimeout(function () {
                if (skel.parentNode) skel.parentNode.removeChild(skel);
            }, 350);
        }

        var scrollLocked = false, savedHtmlOv = '', savedBodyOv = '';
        function lockHostScroll(lock) {
            if (lock === scrollLocked) return;
            scrollLocked = lock;
            if (lock) {
                savedHtmlOv = document.documentElement.style.overflow;
                savedBodyOv = document.body.style.overflow;
                document.documentElement.style.overflow = 'hidden';
                document.body.style.overflow = 'hidden';
            } else {
                document.documentElement.style.overflow = savedHtmlOv;
                document.body.style.overflow = savedBodyOv;
            }
        }

        // Open panel never taller than the space above its bottom offset, so the
        // header/close button can't be pushed off the top of short windows.
        function openDesktopHeight() {
            return Math.max(320, Math.min(650, window.innerHeight - bottomFor() - 16));
        }

        function positionChat() {
            if (!chatIframe) return;
            if (chatOpen && isMobileView()) {
                chatIframe.style.height = window.innerHeight + 'px';
                return;
            }
            if (chatOpen) chatIframe.style.height = openDesktopHeight() + 'px';
            if (!chatOpen) chatIframe.style.width = closedWidth();
            chatIframe.style.bottom = bottomFor() + 'px';
            chatIframe.style.right = rightFor() + 'px';
        }

        function mountChatIframe() {
            if (chatIframe) return;
            chatIframe = document.createElement('iframe');
            chatIframe.id = 'hotelier-chat-widget';
            chatIframe.src = frontendUrl + path + '/chat' + (isMobileView() ? '?layout=phone' : '');
            chatIframe.title = 'Hotel AI Concierge Chat';
            // Same isolation as the booking iframe — sandboxed to our own origin,
            // no access to the host page, no top-navigation hijack.
            chatIframe.setAttribute(
                'sandbox',
                'allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-storage-access-by-user-activation'
            );
            chatIframe.style.cssText =
                'position:fixed;left:auto;top:auto;width:' + closedWidth() + ';height:' + BTN_H + ';' +
                'border:none;z-index:99999;background:transparent;color-scheme:normal;box-shadow:none;' +
                'opacity:0;transition:opacity .3s ease,width .3s ease,height .3s ease;';
            positionChat();
            document.body.appendChild(chatIframe);

            // CHAT_READY reveals as soon as the hotel's colours are known; this is
            // only a safety net if that message never comes.
            chatIframe.addEventListener('load', function () {
                setTimeout(chatReveal, 5000);
            });

            window.addEventListener('message', function (event) {
                if (event.origin !== widgetOrigin || event.source !== chatIframe.contentWindow) return;
                var data = event.data;
                if (!data || typeof data !== 'object') return;

                if (data.type === 'CHAT_DISABLED') {
                    // No guest chat for this hotel: remove the placeholder too.
                    chatRevealed = true;
                    if (skel.parentNode) skel.parentNode.removeChild(skel);
                    if (chatIframe.parentNode) chatIframe.parentNode.removeChild(chatIframe);
                } else if (data.type === 'CHAT_READY') {
                    chatReveal();
                } else if (data.type === 'CHAT_OPEN') {
                    chatReveal();
                    chatOpen = true;
                    if (isMobileView()) {
                        // Phones: full-screen chat (header + input always visible,
                        // never sitting on top of the booking widget).
                        lockHostScroll(true);
                        chatIframe.style.top = '0';
                        chatIframe.style.left = '0';
                        chatIframe.style.right = '0';
                        chatIframe.style.bottom = '0';
                        chatIframe.style.width = '100%';
                        chatIframe.style.height = window.innerHeight + 'px';
                        chatIframe.style.borderRadius = '0';
                        chatIframe.style.boxShadow = 'none';
                    } else {
                        chatIframe.style.width = '400px';
                        chatIframe.style.height = openDesktopHeight() + 'px';
                        // The panel inside draws its own shadow; a shadow on the
                        // transparent iframe box painted a grey rectangle behind it.
                        chatIframe.style.borderRadius = '0';
                        chatIframe.style.boxShadow = 'none';
                    }
                } else if (data.type === 'CHAT_CLOSE') {
                    chatReveal();
                    chatOpen = false;
                    lockHostScroll(false);
                    chatIframe.style.top = 'auto';
                    chatIframe.style.left = 'auto';
                    positionChat();
                    chatIframe.style.width = closedWidth();
                    chatIframe.style.height = BTN_H;
                    chatIframe.style.borderRadius = '0';
                    chatIframe.style.boxShadow = 'none';
                }
            });
        }

        // Let the booking widget take network priority first, then mount chat —
        // but cap the idle wait low so the chat button doesn't appear seconds
        // late (was 2500/1200ms). Also mount immediately on the first user
        // interaction so an eager guest never waits for it.
        var chatMounted = false;
        function mountChatOnce() {
            if (chatMounted) return;
            chatMounted = true;
            mountChatIframe();
        }
        if ('requestIdleCallback' in window) {
            window.requestIdleCallback(mountChatOnce, { timeout: 800 });
        } else {
            setTimeout(mountChatOnce, 400);
        }
        ['pointerdown', 'scroll', 'keydown'].forEach(function (ev) {
            window.addEventListener(ev, mountChatOnce, { once: true, passive: true });
        });

        function reposition() {
            positionFloating();
            positionChat();
        }
        onFloatingChange = reposition;
        window.addEventListener('resize', reposition);
    }

    // Single-tag embed: agar container pe data-hotel-slug hai to explicit
    // init() call ke bina bhi widget khud boot ho jata hai
    function autoInit() {
        if (booted) return;
        var container = document.getElementById('hotelier-booking-widget');
        if (container && (container.getAttribute('data-hotel-slug') || container.getAttribute('data-chain-slug'))) init({});
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', autoInit);
    } else {
        autoInit();
    }

    window.HotelierWidget = {
        init: init,
        initChat: initChat
    };

})(window, document);
