export interface SubspaceMarkProps {
  /** Pixel size; the rail uses 24. */
  readonly size?: number;
  readonly className?: string;
}

/**
 * The Subspace mark, drawn in `currentColor` so it follows the text colour
 * of its parent in both themes. Always decorative: the product name sits
 * beside it.
 */
export function SubspaceMark({ size = 24, className }: SubspaceMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="136 136 240 240"
      aria-hidden="true"
      className={className}
    >
      <g
        transform="translate(256 256) rotate(-45)"
        fill="none"
        stroke="currentColor"
        strokeWidth={18}
        strokeLinejoin="miter"
        strokeLinecap="butt"
      >
        <path d="M-160 0H160" />
        <path d="M-104 0A104 104 0 0 1 92.2605 -48H-52" />
        <path d="M104 0A104 104 0 0 1-92.2605 48H52" />
      </g>
    </svg>
  );
}
