/** Card names as text, so nothing depends on images hosted by other sites. */
export function CardBrands({ className = '' }: { className?: string }) {
    return (
        <span className={`flex items-center gap-1.5 ${className}`}>
            {['Visa', 'Mastercard'].map(name => (
                <span key={name} className="rounded border border-slate-300 bg-white px-1.5 py-0.5 text-[10px] font-bold leading-none text-slate-600">{name}</span>
            ))}
        </span>
    );
}
