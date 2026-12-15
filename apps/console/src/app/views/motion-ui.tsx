import { useEffect, useState, type CSSProperties } from "react";

/**
 * Shared motion primitives for the React views. They follow the same rule as
 * `motion.ts`: every animated class is applied from JS only while motion may
 * run, and the resting state is fully readable without it.
 */

/** Staggered entrance: the class only exists while motion may run. */
export function rise(motion: boolean, index: number): {
  readonly className: string | undefined;
  readonly style: CSSProperties | undefined;
} {
  return motion
    ? { className: "cx-rise", style: { "--cx-i": String(index) } as CSSProperties }
    : { className: undefined, style: undefined };
}

/**
 * Counts a figure up to its value. The resting value is what the DOM carries
 * without motion, and the animation only ever travels towards it.
 */
export function useCountUp(target: number, enabled: boolean): number {
  const [shown, setShown] = useState(enabled ? 0 : target);
  useEffect(() => {
    if (!enabled || typeof requestAnimationFrame !== "function") {
      setShown(target);
      return;
    }
    let frame = 0;
    const started = Date.now();
    const step = (): void => {
      const progress = Math.min(1, (Date.now() - started) / 620);
      const eased = 1 - Math.pow(1 - progress, 3);
      setShown(Math.round(target * eased));
      if (progress < 1) {
        frame = requestAnimationFrame(step);
      }
    };
    frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [target, enabled]);
  return shown;
}

export function CountUp({ value, motion }: { value: number; motion: boolean }) {
  return <>{String(useCountUp(value, motion))}</>;
}

export type AnimatedStatTone =
  | "accent"
  | "info"
  | "ok"
  | "warn"
  | "danger"
  | "mute";

/**
 * One figure of a page's pulse strip: the same `.cx-stat` card the overview
 * uses, plus the shared entrance stagger and count-up. The resting DOM always
 * carries the final number; the animation only travels towards it.
 */
export function AnimatedStat({
  label,
  value,
  suffix,
  hint,
  tone,
  index,
  motion,
  testId,
}: {
  label: string;
  value: number;
  suffix?: string | undefined;
  hint: string;
  tone: AnimatedStatTone;
  index: number;
  motion: boolean;
  testId?: string | undefined;
}) {
  const enter = rise(motion, index);
  return (
    <div
      className={`cx-stat cx-stat--${tone}${enter.className === undefined ? "" : ` ${enter.className}`}`}
      style={enter.style}
      data-testid={testId}
    >
      <p className="cx-stat__label">{label}</p>
      <p className={`cx-stat__value cx-stat__value--${tone}`}>
        <CountUp value={value} motion={motion} />
        {suffix === undefined ? null : (
          <span className="cx-stat__suffix">{suffix}</span>
        )}
      </p>
      <p className="cx-stat__hint">{hint}</p>
    </div>
  );
}
