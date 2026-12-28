// Origin of the page that embeds us. ancestorOrigins comes from the browser and
// cannot be spoofed; the referrer covers browsers without it. '*' means unknown:
// only control messages without guest data are ever posted.
export const PARENT_ORIGIN: string = (() => {
    try {
        const ao = (window.location as any).ancestorOrigins;
        if (ao && ao.length > 0 && ao[0]) return ao[0];
        return document.referrer ? new URL(document.referrer).origin : '*';
    } catch {
        return '*';
    }
})();

const bareHost = (value: string) => value.trim().toLowerCase().replace(/^\*\./, '').replace(/^www\./, '');

/** May this page embed the hotel's widgets? An empty list allows every site. */
export function embedAllowed(allowedDomains?: string | null, parentOrigin: string = PARENT_ORIGIN): boolean {
    const domains = (allowedDomains || '').split(',').map(bareHost).filter(Boolean);
    if (domains.length === 0 || parentOrigin === '*') return true;
    try {
        const host = new URL(parentOrigin).hostname;
        if (host === window.location.hostname) return true; // dashboard preview
        const bare = bareHost(host);
        return domains.some(d => bare === d || bare.endsWith(`.${d}`));
    } catch {
        return true;
    }
}
