/** Is this #rgb / #rrggbb colour light enough for dark text? */
export function isLightColor(hex?: string | null): boolean {
    const digits = (hex || '').replace('#', '');
    const full = digits.length === 3 ? digits.replace(/./g, c => c + c) : digits;
    if (!/^[0-9a-f]{6}/i.test(full)) return true;
    const [r, g, b] = [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16));
    return (r * 299 + g * 587 + b * 114) / 1000 >= 140;
}

/**
 * "Calendar Theme" from Integration: dark, or 'theme' to match the widget's
 * background colour. Light is the calendar's own look and needs no CSS.
 */
export function calendarThemeCss(theme: string, primary: string, background: string): string {
    if (theme !== 'dark' && theme !== 'theme') return '';
    const surface = theme === 'dark' ? '#0f172a' : background;
    const light = isLightColor(surface);
    const text = light ? '#0f172a' : '#f8fafc';
    const muted = light ? '#475569' : '#a3b1c6';
    const line = light ? 'rgba(15,23,42,.12)' : 'rgba(255,255,255,.16)';
    return `
        .calendar-container { background-color: ${surface} !important; border-color: ${primary}30 !important; }
        .calendar-container, .calendar-container [class*="text-slate-9"], .calendar-container [class*="text-slate-8"],
        .calendar-container [class*="text-slate-7"], .calendar-container [class*="text-slate-6"] { color: ${text} !important; }
        .calendar-container [class*="text-slate-5"], .calendar-container [class*="text-slate-4"] { color: ${muted} !important; }
        .calendar-container [class*="text-emerald"] { color: ${light ? '#047857' : '#6ee7b7'} !important; }
        .calendar-container [class*="border-slate"] { border-color: ${line} !important; }
        .calendar-container [class*="hover:bg-slate-100"]:not([aria-selected="true"]):hover { background-color: ${line} !important; }
        .calendar-container button[aria-selected="true"] span[class*="group-aria-selected"] { color: #fff !important; }
    `;
}
