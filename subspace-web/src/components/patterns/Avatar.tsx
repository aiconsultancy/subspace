import { cn } from "cn";

import { avatarHueOf, initialsOf } from "@/lib/format/names.ts";

import type { CSSProperties, ReactNode } from "react";

export type AvatarSize = "sm" | "md" | "lg";

export interface AvatarProps {
  /** The person's or agent's display name; null draws the empty "Unassigned" box. */
  readonly name: string | null;
  /** People are rounded squares, agents are circles. */
  readonly kind?: "human" | "agent" | undefined;
  /** 20px in rows and card footers, 28px (default), 40px in panels. */
  readonly size?: AvatarSize;
  /** True when the name is printed beside it: hidden from assistive tech. */
  readonly decorative?: boolean;
  /**
   * The accessible name and tooltip. Defaults to the name ("Perseus, agent"
   * for agents), or "Unassigned" for the empty box.
   */
  readonly label?: string;
  /** A small mark over the lower right corner, such as the owner's shield. */
  readonly badge?: ReactNode;
  readonly className?: string;
}

const sizes: Readonly<Record<AvatarSize, string>> = {
  sm: "size-5 text-[9px]",
  md: "size-7 text-[11px]",
  lg: "size-10 text-[14px]",
};

const squareRadius: Readonly<Record<AvatarSize, string>> = {
  sm: "rounded-[5px]",
  md: "rounded-[7px]",
  lg: "rounded-[9px]",
};

function defaultLabel(name: string, kind: AvatarProps["kind"]) {
  if (name === "") return { label: "Unassigned", title: "Unassigned" };

  return kind === "agent"
    ? { label: `${name}, agent`, title: `${name} (agent)` }
    : { label: name, title: name };
}

/**
 * Initials in a tinted box. The hue comes from the initials exactly as in
 * Subspace Desktop, so a person has the same colour everywhere.
 *
 * ```tsx
 * <Avatar name="Ada Kim" />
 * <Avatar name="Perseus" kind="agent" size="sm" decorative />
 * <Avatar name={null} />
 * ```
 */
export function Avatar({
  name,
  kind = "human",
  size = "md",
  decorative = false,
  label,
  badge,
  className,
}: AvatarProps) {
  const shape = kind === "agent" ? "rounded-full" : squareRadius[size];
  const trimmed = name?.trim() ?? "";
  const initials = trimmed === "" ? "" : initialsOf(trimmed);
  const names = defaultLabel(trimmed, kind);
  const accessibleName = label ?? names.label;

  const hue: CSSProperties | undefined =
    trimmed === "" ? undefined : { "--avatar-h": avatarHueOf(initials) };

  return (
    <span
      data-avatar={trimmed === "" ? undefined : ""}
      style={hue}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : accessibleName}
      aria-hidden={decorative ? true : undefined}
      title={decorative ? undefined : (label ?? names.title)}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center leading-none font-semibold whitespace-nowrap select-none",
        trimmed === ""
          ? "border-[1.5px] border-dashed border-line"
          : "border border-(--avatar-border) bg-(--avatar-background) text-(--avatar-text)",
        sizes[size],
        shape,
        className,
      )}
    >
      {initials}
      {badge === undefined ? null : (
        <span aria-hidden="true" className="absolute -right-1 -bottom-1 flex">
          {badge}
        </span>
      )}
    </span>
  );
}
