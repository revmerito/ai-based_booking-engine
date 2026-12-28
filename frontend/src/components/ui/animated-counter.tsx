import { useEffect, useRef } from "react";
import { animate, useInView } from "framer-motion";

interface AnimatedCounterProps {
    value: number;
    formatter?: (value: number) => string;
    className?: string;
}

/** Counts up to `value` in under a second and always ends on the exact number. */
export function AnimatedCounter({
    value,
    formatter = (v) => v.toString(),
    className,
}: AnimatedCounterProps) {
    const ref = useRef<HTMLSpanElement>(null);
    const shown = useRef(0);
    const format = useRef(formatter);
    format.current = formatter;
    const isInView = useInView(ref, { once: true });

    useEffect(() => {
        if (!isInView || shown.current === value) return;
        const write = (v: number) => {
            shown.current = v;
            if (ref.current) ref.current.textContent = format.current(v);
        };
        const controls = animate(shown.current, value, {
            duration: 0.8,
            ease: "easeOut",
            onUpdate: (latest) => write(Math.round(latest)),
            // Rounding is only for the frames in between: 0.3% must not end as 0%.
            onComplete: () => write(value),
        });
        return () => controls.stop();
    }, [isInView, value]);

    // The currency can arrive after the number does.
    useEffect(() => {
        if (ref.current) ref.current.textContent = formatter(shown.current);
    });

    return <span ref={ref} className={className} />;
}
