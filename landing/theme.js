/* Light/dark theme for every landing page. Load it right after the inline
   tailwind.config: it points Tailwind's colours at the variables in theme.css,
   so "white" means ink on the light theme and the markup needs no changes. */
(function () {
    var DEFAULT_THEME = 'light';
    var root = document.documentElement;
    var color = function (name) { return 'rgb(var(--c-' + name + ') / <alpha-value>)'; };
    var colors = tailwind.config.theme.extend.colors;
    Object.assign(colors, {
        white: color('white'),
        darkBg: color('bg'),
        darkCard: color('card'),
        accentCyan: color('accent'),
        slate: { 100: color('slate-100'), 200: color('slate-200'), 300: color('slate-300'), 400: color('slate-400'), 500: color('slate-500'), 600: color('slate-600') },
        emerald: { 400: color('emerald-400') },
        amber: { 400: color('amber-400') },
        rose: { 300: color('rose-300'), 400: color('rose-400') }
    });

    function saved() {
        try { return localStorage.getItem('theme'); } catch (e) { return null; }
    }

    // Additive blending makes the 3D particles invisible on a white page.
    function tintScene() {
        if (typeof THREE === 'undefined' || typeof scene === 'undefined' || !scene) return;
        var blending = root.classList.contains('light') ? THREE.NormalBlending : THREE.AdditiveBlending;
        scene.traverse(function (o) {
            if (o.material) { o.material.blending = blending; o.material.needsUpdate = true; }
        });
    }

    root.classList.toggle('light', (saved() || DEFAULT_THEME) === 'light');
    window.addEventListener('load', function () { setTimeout(tintScene, 0); });

    // Delegated: the header arrives later, through fetch.
    document.addEventListener('click', function (event) {
        if (!event.target.closest('.theme-switch')) return;
        var light = root.classList.toggle('light');
        try { localStorage.setItem('theme', light ? 'light' : 'dark'); } catch (e) { /* private mode */ }
        tintScene();
    });
})();
