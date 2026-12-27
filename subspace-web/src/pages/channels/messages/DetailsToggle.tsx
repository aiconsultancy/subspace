import { Link } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";

/** Opens and closes the panel beside the channel. */
export function DetailsToggle({ open }: { readonly open: boolean }) {
  return (
    <Link
      to="."
      search={(previous) => ({
        ...previous,
        details: open ? undefined : "people",
        thread: undefined,
      })}
      aria-label={open ? "Close channel details" : "Channel details"}
      className={buttonVariants({
        variant: "ghost",
        size: "icon",
        className: "text-muted-foreground max-md:size-11",
      })}
    >
      <Icon name="people" />
    </Link>
  );
}
