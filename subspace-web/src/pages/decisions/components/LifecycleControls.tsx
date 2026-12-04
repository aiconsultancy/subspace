import { useEffect, useRef, useState } from "react";

import { mayChoosePrimaryIssue } from "@/pages/decisions/lifecycle.ts";
import { Button } from "@/components/ui/button.tsx";

import { AssignmentEditor } from "./AssignmentEditor.tsx";
import { PrimaryIssueEditor } from "./PrimaryIssueEditor.tsx";
import { WithdrawEditor } from "./WithdrawEditor.tsx";

import type { RefObject } from "react";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";

type Editor = "assign" | "primary" | "withdraw";

export interface LifecycleControlsProps {
  readonly decision: DecisionDetail;
  readonly reference: string;
  readonly projectName: string;
  /** Where focus goes when the opener is gone. */
  readonly heading: RefObject<HTMLHeadingElement | null>;
  readonly announce: (message: string) => void;
  readonly reread: () => Promise<DecisionDetail | null>;
  readonly reload: () => void;
  readonly onWithdrawn: (saved: DecisionDetail) => void;
}

const labels: Readonly<Record<Editor, string>> = {
  assign: "Change assignment",
  primary: "Set primary issue",
  withdraw: "Withdraw proposal",
};

/**
 * The lifecycle actions under the properties, and the editor that
 * replaces them while open. A save against a changed decision keeps the
 * editor open on the newer version; a refused save closes it with its
 * reason below the actions.
 */
export function LifecycleControls({
  decision,
  reference,
  projectName,
  heading,
  announce,
  reread,
  reload,
  onWithdrawn,
}: LifecycleControlsProps) {
  const [open, setOpen] = useState<{ editor: Editor; version: number } | null>(
    null,
  );

  const [stale, setStale] = useState<string | null>(null);
  const openers = useRef<Partial<Record<Editor, HTMLButtonElement | null>>>({});
  const returnTo = useRef<Editor | null>(null);

  const offered: Editor[] = [];

  if (decision.canReassign === true) offered.push("assign");

  if (mayChoosePrimaryIssue(decision)) offered.push("primary");

  if (decision.canWithdraw === true) offered.push("withdraw");

  // After an editor closes, focus its opener, or the heading if it is gone.
  useEffect(() => {
    if (open !== null || returnTo.current === null) return;

    const opener = openers.current[returnTo.current];

    returnTo.current = null;
    (opener?.isConnected === true ? opener : heading.current)?.focus();
  });

  const close = () => {
    returnTo.current = open?.editor ?? null;
    setOpen(null);
  };

  const onSaved = (message: string) => {
    close();
    announce(message);
  };

  const onStale = (message: string) => {
    close();
    setStale(message);
    void reread();
  };

  // The editor stays open with its input; it saves against the newer version.
  const takeLatest = async () => {
    const latest = await reread();

    if (latest !== null)
      setOpen((current) =>
        current === null ? null : { ...current, version: latest.version },
      );
  };

  const onChanged = () => {
    void takeLatest();
  };

  const onGone = () => {
    close();
    reload();
  };

  if (offered.length === 0 && open === null) return null;

  return (
    <div className="mt-3">
      {open === null ? (
        <div className="flex flex-col items-start">
          {offered.map((editor) => (
            <Button
              key={editor}
              ref={(button) => {
                openers.current[editor] = button;
              }}
              type="button"
              size="sm"
              variant="ghost"
              data-lifecycle-action={editor}
              onClick={() => {
                setStale(null);
                setOpen({ editor, version: decision.version });
              }}
            >
              {labels[editor]}
            </Button>
          ))}
        </div>
      ) : null}
      {open?.editor === "assign" ? (
        <AssignmentEditor
          decision={decision}
          reference={reference}
          version={open.version}
          onSaved={onSaved}
          onChanged={onChanged}
          onStale={onStale}
          onGone={onGone}
          onCancel={close}
        />
      ) : null}
      {open?.editor === "withdraw" ? (
        <WithdrawEditor
          decision={decision}
          reference={reference}
          version={open.version}
          onChanged={onChanged}
          onStale={onStale}
          onGone={onGone}
          onCancel={close}
          onWithdrawn={(saved) => {
            setOpen(null);
            onWithdrawn(saved);
          }}
        />
      ) : null}
      {open?.editor === "primary" ? (
        <PrimaryIssueEditor
          decision={decision}
          reference={reference}
          version={open.version}
          projectName={projectName}
          onSaved={onSaved}
          onChanged={onChanged}
          onStale={onStale}
          onGone={onGone}
          onCancel={close}
        />
      ) : null}
      {stale === null ? null : (
        <p role="alert" className="mt-2 text-[13px] font-medium text-danger">
          {stale}
        </p>
      )}
    </div>
  );
}
