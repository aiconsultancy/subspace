import { Link } from "@tanstack/react-router";
import { useRef } from "react";

import {
  panelFrameClass,
  textLinkClass,
} from "@/components/patterns/classes.ts";
import { useRowFocus } from "@/components/patterns/use-row-focus.ts";

import { MentionRow } from "./MentionRow.tsx";
import { NeedRow } from "./NeedRow.tsx";

import type { listNeeds } from "./needs.ts";

/** The rows of every kind in one list, then links to what each kind has beyond them. */
export function NeedList({ rows, rest }: ReturnType<typeof listNeeds>) {
  const { list, handleFocus } = useRowFocus<HTMLUListElement>();
  const claims = useRef(0);

  // While several mentions load, this tab goes to the last one clicked.
  function claimTab() {
    claims.current += 1;
    const claim = claims.current;

    return () => claim === claims.current;
  }

  return (
    <>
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
                claimTab={claimTab}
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
