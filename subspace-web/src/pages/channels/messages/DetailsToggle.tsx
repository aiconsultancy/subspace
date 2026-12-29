import { Link } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";

import { detailsToggleId } from "@/pages/channels/channel-focus.ts";
import { withoutDetails } from "./details-search.ts";

/** Opens and closes the panel beside the channel. */
export function DetailsToggle({ open }: { readonly open: boolean }) {
  return (
    <Link
      id={detailsToggleId}
      to="."
      search={(previous) => ({
        ...withoutDetails(previous),
        details: open ? undefined : "people",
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
