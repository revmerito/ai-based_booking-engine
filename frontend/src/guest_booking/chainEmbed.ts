import { useEffect, useRef, type RefObject } from 'react';
import { PARENT_ORIGIN } from '@/guest_booking/embed';

const embedded = () => window.parent !== window;
const post = (message: object) => window.parent.postMessage(message, PARENT_ORIGIN);

/**
 * widget-v3.js lays the open pickers over the host page. Older embeds are a
 * plain iframe that can only grow; those sites keep working unchanged.
 */
export const hasLoader = () => embedded() && new URLSearchParams(window.location.search).get('loader') === '1';
export const isPlainIframe = () => embedded() && !hasLoader();

interface Options { ready: boolean; layout: string; open: boolean; sheet: boolean }

/** Keeps the host page's iframe as big as the bar plus whatever is open. */
export function useChainEmbed(root: RefObject<HTMLElement>, { ready, layout, open, sheet }: Options) {
    const sent = useRef(0);

    useEffect(() => {
        if (ready && hasLoader()) post({ type: 'WIDGET_READY', layout });
    }, [ready, layout]);

    // Before the sizes below: the loader first makes room, then fits it.
    useEffect(() => {
        if (ready && embedded()) post({ type: 'RESIZE_OVERLAY', open, sheet: open && sheet });
    }, [ready, open, sheet]);

    useEffect(() => {
        const el = root.current;
        if (!ready || !el || !embedded()) return;
        const loader = hasLoader();
        const coversScreen = open && sheet;
        if (loader && coversScreen) return; // the loader pins the iframe full screen
        let shrinkTimer: ReturnType<typeof setTimeout> | undefined;
        const measure = () => {
            const bar = layout === 'floating' && loader ? document.getElementById('hotelier-search-widget') : null;
            const base = bar ? bar.getBoundingClientRect().height + 48 : el.getBoundingClientRect().height;
            // A phone sheet needs most of a screen; the host's height is unknown here.
            let height = coversScreen ? Math.max(base, Math.min(560, window.screen.height - 200)) : base;
            document.querySelectorAll('[data-radix-popper-content-wrapper]').forEach(p => {
                height = Math.max(height, p.getBoundingClientRect().bottom + 24);
            });
            return { height: Math.ceil(height), base: Math.ceil(base) };
        };
        const send = ({ height, base }: { height: number; base: number }) => {
            if (height <= 0 || height === sent.current) return;
            sent.current = height;
            post(loader ? { type: 'WIDGET_HEIGHT', height, baseHeight: base } : { type: 'RESIZE_SEARCH_WIDGET', height });
        };
        const update = () => {
            clearTimeout(shrinkTimer);
            const size = measure();
            if (size.height >= sent.current) send(size);
            // Going from one picker to the next must not make the page jump.
            else shrinkTimer = setTimeout(() => send(measure()), 200);
        };
        update();
        const resize = new ResizeObserver(update);
        resize.observe(el);
        const mutations = new MutationObserver(update);
        mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
        // The picker is still animating when it is first measured.
        const settled = setTimeout(update, 450);
        return () => {
            clearTimeout(shrinkTimer);
            clearTimeout(settled);
            resize.disconnect();
            mutations.disconnect();
        };
    }, [ready, layout, open, sheet]);  // eslint-disable-line react-hooks/exhaustive-deps

    // In a plain iframe a picker can open below the fold of the host page. The
    // pickers are position: fixed, and browsers don't scroll a host page for
    // those, so it scrolls to the bar when part of the picker is off screen.
    useEffect(() => {
        if (!open || !isPlainIframe() || !('IntersectionObserver' in window)) return;
        let seen: IntersectionObserver | undefined;
        const timer = setTimeout(() => {
            const picker = document.querySelector('[data-radix-popper-content-wrapper], [aria-modal="true"] > *');
            if (!picker) return;
            seen = new IntersectionObserver(([entry]) => {
                seen?.disconnect();
                if (entry.intersectionRatio < 0.98) root.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
            });
            seen.observe(picker);
        }, 300);
        return () => { clearTimeout(timer); seen?.disconnect(); };
    }, [open, sheet]);  // eslint-disable-line react-hooks/exhaustive-deps
}
