// Chat-only embed. The chat itself lives in widget-v3.js, so both embeds
// behave the same; this file only loads it.
(function (window, document) {
    'use strict';

    var SCRIPT_ORIGIN = (function () {
        try {
            var src = document.currentScript && document.currentScript.src;
            return src ? new URL(src).origin : null;
        } catch (e) {
            return null;
        }
    })();

    function initChat(config) {
        config = config || {};
        // Older snippets also placed <div id="hotelier-chat-widget" data-hotel-slug>.
        var holder = document.querySelector('div#hotelier-chat-widget[data-hotel-slug]');
        var options = {
            hotelSlug: config.hotelSlug || (holder && holder.getAttribute('data-hotel-slug')),
            // A brand with several hotels: the guest picks the hotel first.
            chainSlug: config.chainSlug,
            frontendUrl: config.frontendUrl || SCRIPT_ORIGIN || window.location.origin,
            primaryColor: config.primaryColor
        };
        if (!options.hotelSlug && !options.chainSlug) {
            console.error('Hotelier Chat: missing hotelSlug or chainSlug in config');
            return;
        }
        if (window.HotelierWidget && window.HotelierWidget.initChat) {
            window.HotelierWidget.initChat(options);
            return;
        }
        var script = document.createElement('script');
        script.src = options.frontendUrl + '/widget-v3.js?chat=1';
        script.async = true;
        script.onload = function () {
            window.HotelierWidget.initChat(options);
        };
        (document.head || document.documentElement).appendChild(script);
    }

    window.HotelierChat = { init: initChat };
})(window, document);
