import { Link } from "@tanstack/react-router";

import {
  panelFrameClass,
  textLinkClass,
} from "@/components/patterns/classes.ts";
import { useRowFocus } from "@/components/patterns/use-row-focus.ts";
import { useChangeReadState } from "@/integrations/notifications/mutations.ts";
import { useOpenNotification } from "@/pages/inbox/use-open-notification.ts";

import { MentionRow } from "./MentionRow.tsx";
import { NeedRow } from "./NeedRow.tsx";

import type { listNeeds } from "./needs.ts";

/** The rows of every kind in one list, then links to what each kind has beyond them. */
export function NeedList({ rows, rest }: ReturnType<typeof listNeeds>) {
  const { list, handleFocus } = useRowFocus<HTMLUListElement>();
  const opening = useOpenNotification(useChangeReadState());

  return (
    <>
      {opening.problem ? (
        <p role="alert" className="text-sm text-danger">
          {opening.problem}
        </p>
      ) : null}
      {rows.length > 0 ? (
        <ul
          ref={list}
          onFocusCapture={handleFocus}
          aria-label="Needs you"
          className={`${panelFrameClass} overflow-hidden`}
        >
          {rows.map((need) =>
            need.notification ? (
              <MentionRow
                key={need.key}
                item={need.notification}
                opening={opening}
              />
            ) : (
              <NeedRow key={need.key} need={need} />
            ),
          )}
        </ul>
      ) : null}
      {rest.length > 0 ? (
        <ul aria-label="More" className="flex flex-wrap gap-x-5 gap-y-3">
          {rest.map(({ all, many }) => (
            <li key={many}>
              <Link to={all.to} search={all.search} className={textLinkClass}>
                More {many}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
