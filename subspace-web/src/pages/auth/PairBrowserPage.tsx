import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useId, useRef, useState, useSyncExternalStore } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useServices } from "@/app/services-context.ts";
import { takeReturnUrl } from "@/lib/auth/session.ts";
import {
  defaultLabel,
  labelMaxLength,
  normaliseLabel,
  readInvite,
} from "@/lib/pairing/invite.ts";

import { refusalTexts } from "./pairing-refusals.ts";
import { signInNotices } from "./sign-in-notices.ts";
import { SignInLayout } from "./SignInLayout.tsx";

import type { SubmitEvent } from "react";

const inputClass =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring aria-invalid:border-danger";

function browserLabel() {
  return (
    defaultLabel({
      userAgent: globalThis.navigator.userAgent,
      platform: globalThis.navigator.platform,
    }) ?? ""
  );
}

/**
 * Pairing this browser: the person pastes an invite from one of their
 * signed-in devices (or an administrator), may name the browser, and the
 * browser registers its own key. The invite field always starts empty: an
 * invite never travels in an address.
 */
export function PairBrowserPage() {
  const { auth } = useServices();
  const state = useSyncExternalStore(auth.subscribe, auth.getState);
  const search = useSearch({ from: "/pair" });
  const navigate = useNavigate();
  const [invite, setInvite] = useState("");
  const [label, setLabel] = useState(browserLabel);
  const [inviteInvalid, setInviteInvalid] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const inviteRef = useRef<HTMLInputElement>(null);
  const inviteId = useId();
  const inviteHelpId = useId();
  const inviteErrorId = useId();
  const labelId = useId();
  const labelHelpId = useId();
  const busy = state.status === "signingIn" && state.provider === "pairing";
  const refusal = attempted && !busy ? state.refusal : null;
  // A failure that is not a refusal, such as storage that would not save the key.
  const notice = attempted && !busy && refusal === null ? state.notice : null;

  const otherProviders = state.providers.some(
    (provider) => provider.kind !== "pairing",
  );

  const onSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();

    const value = readInvite(invite);

    if (value === undefined) {
      setInviteInvalid(true);
      inviteRef.current?.focus();

      return;
    }

    setInviteInvalid(false);
    setAttempted(true);
    await auth.signIn("pairing", search.returnUrl ?? "/", {
      kind: "pairing",
      invite: value,
      label: normaliseLabel(label),
    });

    if (!auth.isSignedIn()) return;

    setInvite("");
    await navigate({ href: takeReturnUrl(), replace: true });
  };

  const message = refusal === null ? null : refusalTexts[refusal];

  return (
    <SignInLayout>
      <h2 className="text-2xl font-semibold text-strong">Pair this browser</h2>
      <p className="text-muted-foreground">
        Paste an invite to sign in with this browser. It makes its own key,
        which stays in this browser.
      </p>
      <div aria-live="polite">
        {message === null ? null : (
          <Callout
            tone={refusal === "unconfirmed" ? "warning" : "error"}
            title={message.title}
            role="note"
          >
            {message.body}
          </Callout>
        )}
        {notice === null ? null : (
          <Callout tone="error" role="note">
            {signInNotices[notice]}
          </Callout>
        )}
      </div>
      <form
        noValidate
        onSubmit={(event) => {
          void onSubmit(event);
        }}
        className="flex flex-col gap-4"
      >
        <div className="flex flex-col gap-1">
          <label htmlFor={inviteId} className="text-[13px] font-medium">
            Invite
          </label>
          <input
            ref={inviteRef}
            id={inviteId}
            name="invite"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="spair1.…"
            value={invite}
            aria-invalid={inviteInvalid}
            aria-describedby={
              inviteInvalid ? `${inviteErrorId} ${inviteHelpId}` : inviteHelpId
            }
            onChange={(event) => {
              setInvite(event.target.value);
              setInviteInvalid(false);
            }}
            className={`${inputClass} font-mono text-[13px]`}
          />
          {inviteInvalid ? (
            <p id={inviteErrorId} className="text-xs text-danger">
              {refusalTexts.invalidInvite.body}
            </p>
          ) : null}
          <p id={inviteHelpId} className="text-xs text-muted-foreground">
            To get one, choose Pair another device in the account menu on a
            device that is already signed in, or ask a Subspace administrator.
            An invite works once.
          </p>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={labelId} className="text-[13px] font-medium">
            Name for this browser (optional)
          </label>
          <input
            id={labelId}
            name="label"
            autoComplete="off"
            maxLength={labelMaxLength}
            value={label}
            aria-describedby={labelHelpId}
            onChange={(event) => {
              setLabel(event.target.value);
            }}
            className={inputClass}
          />
          <p id={labelHelpId} className="text-xs text-muted-foreground">
            Shown in your list of devices, so you can tell them apart.
          </p>
        </div>
        <Button
          type="submit"
          size="lg"
          className="w-full"
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? "Pairing…" : "Pair this browser"}
        </Button>
      </form>
      {otherProviders ? (
        <Link
          to="/sign-in"
          search={search}
          className="self-start text-sm text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
        >
          Sign in another way
        </Link>
      ) : null}
    </SignInLayout>
  );
}
