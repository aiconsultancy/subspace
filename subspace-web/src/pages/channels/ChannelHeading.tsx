import { Link } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";

/** What is open beside the list; on a phone, with the way back to the list. */
export function ChannelHeading({ name }: { readonly name: string }) {
  return (
    <div className="flex min-h-12 shrink-0 items-center gap-2 px-2 md:px-5">
      <Link
        to="/channels"
        aria-label="Back to channels"
        className={buttonVariants({
          variant: "ghost",
          size: "icon",
          className: "size-11 text-muted-foreground md:hidden",
        })}
      >
        <Icon name="chevronLeft" />
      </Link>
      <h2 className="min-w-0 truncate text-[15px] font-semibold text-strong">
        {name}
      </h2>
    </div>
  );
}
