import type { CSSProperties } from "react";

export { cn } from "cn";

/** Inline styles that also set CSS custom properties, such as `--sidebar-width`. */
export type CSSVariables = CSSProperties & Record<`--${string}`, string | number | undefined>;
