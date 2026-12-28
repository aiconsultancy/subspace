import { useState } from "react";

import { useIssueLookup } from "@/integrations/issues/queries.ts";
import { useUpdateDecision } from "@/integrations/decisions/mutations.ts";
import {
  choosePrimaryIssue,
  listsEveryLink,
  primaryCandidates,
  primaryIssueBody,
  primaryIssueChanged,
  referenceProblem,
  tooManyLinks,
} from "./lifecycle.ts";
import { useEditor } from "./use-editor.ts";

import type { RefObject } from "react";
import type { EditorProps } from "./use-editor.ts";

/** The select's value for "Link another issue…". */
export const linkAnother = "link-another";

interface Found {
  readonly id: string;
  readonly identifier: string;
}

/**
 * Set primary issue: a linked issue in the decision's project, or another
 * issue found by its key and linked when saving. Another issue is offered
 * only when the decision lists every issue it links.
 */
export function usePrimaryIssue(
  props: EditorProps,
  projectName: string,
  select: RefObject<HTMLSelectElement | null>,
  keyInput: RefObject<HTMLInputElement | null>,
) {
  const { decision, reference, version, onSaved } = props;
  const candidates = primaryCandidates(decision);
  const canLink = listsEveryLink(decision);
  const update = useUpdateDecision(reference);
  const lookup = useIssueLookup();

  const editor = useEditor(select, props, primaryIssueChanged);

  const [choice, setChoice] = useState(() => {
    if (candidates.length === 1) return candidates[0]?.id ?? "";

    return candidates.length === 0 && canLink ? linkAnother : "";
  });

  const [key, setKey] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [status, setStatus] = useState("");
  const prefix = `${decision.projectKey.toUpperCase()}-`;
  const busy = update.isPending || lookup.isPending;

  // A key's problem belongs to the key box.
  const invalid = (message: string) => {
    editor.invalid(message);
    keyInput.current?.focus();
  };

  const find = async (): Promise<Found | null> => {
    const wanted = key.trim().toUpperCase();

    setStatus("");
    setFound(null);

    if (wanted === "") {
      invalid(`Enter the key of an issue in ${projectName}.`);

      return null;
    }

    const linked = candidates.find(
      (issue) => issue.identifier.toUpperCase() === wanted,
    );

    if (linked) {
      setChoice(linked.id);
      editor.clear();
      setStatus(
        `${linked.identifier} is already linked, so it’s chosen above.`,
      );
      select.current?.focus();

      return null;
    }

    if (!wanted.startsWith(prefix)) {
      invalid(
        `${wanted} is in another project. Choose an issue in ${projectName}.`,
      );

      return null;
    }

    try {
      const issue = await lookup.lookUp(wanted);
      const next = { id: issue.id, identifier: issue.identifier };

      editor.clear();
      setFound(next);
      setStatus(`Links ${issue.identifier}: ${issue.title}`);

      return next;
    } catch (error) {
      invalid(referenceProblem(wanted, error, "issue"));

      return null;
    }
  };

  const save = async () => {
    if (busy) return;

    const chosen =
      choice === linkAnother
        ? (found ?? (await find()))
        : (candidates.find((issue) => issue.id === choice) ?? null);

    // Cancelled, or the page left, while it looked the issue up.
    if (select.current === null) return;

    if (chosen === null) {
      if (choice === "") editor.invalid(choosePrimaryIssue);

      return;
    }

    if (editor.stale()) return;

    const body = primaryIssueBody(decision, version, chosen.id);

    if (body === null) {
      editor.invalid(tooManyLinks);

      return;
    }

    update.mutate(body, {
      onSuccess: () => {
        onSaved(`Primary issue set to ${chosen.identifier}.`);
      },
      onError: editor.fail,
    });
  };

  return {
    editor,
    candidates,
    /** Another issue can be found and linked (every link is listed). */
    canLink,
    choice,
    key,
    status,
    busy,
    finding: lookup.isPending,
    saving: update.isPending,
    find,
    save,
    choose: (value: string) => {
      setChoice(value);
      setStatus("");
      editor.clear();

      if (value === linkAnother)
        queueMicrotask(() => keyInput.current?.focus());
    },
    type: (value: string) => {
      setKey(value);
      setFound(null);
    },
  };
}
