import { cn } from "cn";

const size = 10;
const gap = 40;

/* Circles that grow towards the top right; every 17th is the accent. */
const dots = Array.from({ length: size * size }, (_, index) => {
  const row = Math.floor(index / size);
  const column = index % size;
  const radius = ((column + (size - 1 - row)) / (2 * (size - 1))) * 6;

  return { index, row, column, radius };
}).filter((dot) => dot.radius >= 1.2);

/** The decorative dot field on the sign-in page's brand panel. */
export function DotField() {
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${size * gap} ${size * gap}`}
      className="absolute top-0 right-0 w-1/2 max-w-105"
    >
      {dots.map((dot) => (
        <circle
          key={dot.index}
          cx={dot.column * gap + gap / 2}
          cy={dot.row * gap + gap / 2}
          r={dot.radius}
          className={cn(
            dot.index % 17 === 3
              ? "fill-primary"
              : "fill-muted-foreground opacity-55",
          )}
        />
      ))}
    </svg>
  );
}
