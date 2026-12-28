import { useNavigate } from "@tanstack/react-router";
import { Dialog } from "radix-ui";
import { useEffect, useId, useState } from "react";

import { useGlobalSearch } from "@/integrations/search/queries.ts";

import { SearchField } from "./SearchField.tsx";
import { SearchFilters } from "./SearchFilters.tsx";
import { SearchRows } from "./SearchRows.tsx";
import { resultGroups, rowKey } from "./groups.ts";
import { usePaletteStart } from "./use-palette-start.ts";

import type { KeyboardEvent } from "react";
import type { Identity } from "@/integrations/identity/identity.ts";
import type { SearchFilter, SearchRow } from "./groups.ts";

interface SearchPaletteProps {
  readonly identity: Identity;
  readonly onClose: () => void;
  readonly restoreFocus: (event: Event) => void;
}

const types = {
  all: undefined,
  issue: "issues",
  document: "documents",
  decision: "decisions",
  project: "projects",
};

function searchStatus(
  term: string,
  busy: boolean,
  failed: boolean,
  count: number,
) {
  if (term === "") return "";

  if (busy) return "Searching…";

  if (failed) return "Search could not be completed.";

  return count === 1 ? "1 result" : `${String(count)} results`;
}

export function SearchPalette({
  identity,
  onClose,
  restoreFocus,
}: SearchPaletteProps) {
  const navigate = useNavigate();
  const id = useId();
  const [text, setText] = useState("");
  const [term, setTerm] = useState("");
  const [filter, setFilter] = useState<SearchFilter>("all");
  const [project, setProject] = useState("");
  const [chosen, setChosen] = useState<string>();

  const { projects, recent, remember, pages } = usePaletteStart(identity);
  const input = text.trim();
  const waiting = input !== term;

  const query: { q: string; project: string; types?: string } = {
    q: waiting ? "" : term,
    project,
  };

  const kind = types[filter];

  if (kind !== undefined) query.types = kind;

  const search = useGlobalSearch(identity.me.userId, query);

  const results = waiting || search.isError ? undefined : search.data;

  const groups = resultGroups(
    input,
    filter,
    results,
    project === ""
      ? recent
      : recent.filter((record) => record.projectKey === project),
    pages,
    project !== "",
  );

  const rows = groups.flatMap((group) => group.rows);

  // By its key, as a row that arrives later must not move the choice.
  const active = Math.max(
    0,
    rows.findIndex((row) => rowKey(row) === chosen),
  );

  const busy = input !== "" && (waiting || search.isFetching);

  const status = searchStatus(input, busy, search.isError, rows.length);

  useEffect(() => {
    const timer = setTimeout(() => {
      setTerm(input);
    }, 150);

    return () => {
      clearTimeout(timer);
    };
  }, [input]);

  // Rows that arrive above the chosen one push it down.
  useEffect(() => {
    if (chosen === undefined) return;

    document
      .querySelector(`#${CSS.escape(`${id}-${String(active)}`)}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active, chosen, id]);

  function choose(row: SearchRow) {
    onClose();

    if (row.type === "page") {
      void navigate({ to: row.to, search: { outcome: row.outcome } });

      return;
    }

    const { record } = row;

    if (row.type === "record") remember(record);

    if (record.kind === "issue")
      void navigate({
        to: "/issues/$issueKey",
        params: { issueKey: record.key },
      });

    if (record.kind === "document")
      void navigate({
        to: "/documents/$reference",
        params: { reference: record.key },
      });

    if (record.kind === "decision")
      void navigate({
        to: "/decisions/$decisionId",
        params: { decisionId: record.key },
      });

    if (record.kind === "project")
      void navigate({
        to: "/projects/$projectKey",
        params: { projectKey: record.key },
      });
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || rows.length === 0) return;

    if (event.key === "Enter") {
      const row = rows[active];

      if (row) {
        event.preventDefault();
        choose(row);
      }
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();

      const next =
        (active + (event.key === "ArrowDown" ? 1 : -1) + rows.length) %
        rows.length;

      const row = rows[next];

      if (row) setChosen(rowKey(row));
    }
  }

  return (
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-overlay" />
      <Dialog.Content
        aria-describedby={undefined}
        onCloseAutoFocus={restoreFocus}
        className="fixed inset-x-3 top-[8dvh] z-50 mx-auto flex max-h-[84dvh] max-w-xl flex-col rounded-lg border border-line bg-card text-foreground shadow-2xl outline-none sm:inset-x-6"
      >
        <Dialog.Title className="sr-only">Global search</Dialog.Title>
        <SearchField
          text={text}
          listId={id}
          active={rows.length > 0 ? active : null}
          onText={(next) => {
            setText(next);
            setChosen(undefined);
          }}
          onKeyDown={onKeyDown}
        />
        <SearchFilters
          filter={filter}
          project={project}
          projects={projects}
          onFilter={(next) => {
            setFilter(next);
            setChosen(undefined);
          }}
          onProject={(next) => {
            setProject(next);
            setChosen(undefined);
          }}
        />
        <SearchRows
          id={id}
          groups={groups}
          rows={rows}
          active={active}
          text={input}
          onChoose={choose}
        />
        <output className="px-4 pb-3 text-xs text-muted-foreground empty:hidden">
          {status}
        </output>
      </Dialog.Content>
    </Dialog.Portal>
  );
}
