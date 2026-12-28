import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ServicesContext } from "@/app/services-context.ts";
import { Toaster } from "@/components/patterns/Toaster.tsx";
import { ApiError } from "@/lib/api/errors.ts";
import { createTestServices } from "@/test/services.ts";

import { useIssueEvidenceRemoval } from "./use-issue-evidence-removal.ts";

const changed = "This evidence changed. Review it before removing it.";
const unavailable = /briefly unavailable/u;

async function fail(kind: "unavailable" | "versionConflict"): Promise<never> {
  throw new ApiError({ kind, status: 0, problem: null, correlationId: null });
}

/** A toast is in the page before it is in view, and stays there behind a newer one. */
async function expectInView(text: RegExp | string) {
  await waitFor(() => {
    expect(screen.getByText(text)).toBeVisible();
  });
}

/** The hook with its question open, beside the toasts that the app shows. */
function askWithToasts() {
  const services = createTestServices();

  const { result } = renderHook(
    () =>
      useIssueEvidenceRemoval({
        successMessage: "Evidence removed",
        canRemove: () => true,
        focusFallback: () => undefined,
      }),
    {
      wrapper: ({ children }) => (
        <ServicesContext.Provider value={services}>
          <button type="button">Remove</button>
          {children}
          <Toaster />
        </ServicesContext.Provider>
      ),
    },
  );

  const opener = screen.getByRole<HTMLButtonElement>("button", {
    name: "Remove",
  });

  function ask(id = "entry") {
    act(() => result.current.open({ id }, opener, [id]));
  }

  ask();
  // The next test would show what is left of these.
  onTestFinished(() => {
    toast.dismiss();
  });

  return {
    ask,
    cancel: () => act(() => result.current.handleDismiss()),
    tryTo: async (write: () => Promise<unknown>) =>
      act(async () => result.current.remove(write)),
  };
}

describe("evidence removal toasts", () => {
  it("takes the reason away when the next try works", async () => {
    const { tryTo } = askWithToasts();

    await tryTo(async () => fail("versionConflict"));
    await expectInView(changed);

    await tryTo(async () => undefined);
    await waitFor(() => {
      expect(screen.queryByText(changed)).not.toBeInTheDocument();
    });
  });

  it("leaves one reason when the next try fails too", async () => {
    const { tryTo } = askWithToasts();

    await tryTo(async () => fail("versionConflict"));
    await expectInView(changed);

    await tryTo(async () => fail("unavailable"));
    await expectInView(unavailable);
    await waitFor(() => {
      expect(screen.getAllByRole("listitem")).toHaveLength(1);
    });
  });

  it("takes the reason away when a try after Cancel works", async () => {
    const { ask, cancel, tryTo } = askWithToasts();

    await tryTo(async () => fail("versionConflict"));
    cancel();
    await expectInView(changed);

    ask();
    await tryTo(async () => undefined);
    await waitFor(() => {
      expect(screen.queryByText(changed)).not.toBeInTheDocument();
    });
  });

  it("keeps the reason while another entry is removed", async () => {
    const { ask, cancel, tryTo } = askWithToasts();

    await tryTo(async () => fail("versionConflict"));
    cancel();
    ask("another");

    const dismissed = vi.spyOn(toast, "dismiss");

    await tryTo(async () => fail("unavailable"));

    await expectInView(unavailable);
    expect(dismissed).not.toHaveBeenCalled();
  });

  it("shows why a later try failed above newer toasts", async () => {
    const { tryTo } = askWithToasts();

    await tryTo(async () => fail("versionConflict"));
    await expectInView(changed);

    // For good: the reason would come back into view as they go.
    for (const name of ["One", "Two", "Three"])
      toast.success(name, { duration: Number.POSITIVE_INFINITY });

    await expectInView("Three");
    await tryTo(async () => fail("unavailable"));
    await waitFor(() => {
      expect(screen.getByText(unavailable)).toBeVisible();
    });
  });
});

describe("evidence removal focus", () => {
  it("releases the opener when focus has already moved elsewhere", () => {
    const services = createTestServices();
    const focusFallback = vi.fn<() => void>();

    const { result } = renderHook(
      () =>
        useIssueEvidenceRemoval({
          successMessage: "Evidence removed",
          canRemove: () => true,
          focusFallback,
        }),
      {
        wrapper: ({ children }) => (
          <ServicesContext.Provider value={services}>
            <button type="button">Remove</button>
            <button type="button">Other</button>
            {children}
          </ServicesContext.Provider>
        ),
      },
    );

    const opener = screen.getByRole<HTMLButtonElement>("button", {
      name: "Remove",
    });

    const other = screen.getByRole("button", { name: "Other" });

    act(() => result.current.open({ id: "entry" }, opener, ["entry"]));
    act(() => result.current.handleDismiss());
    other.focus();

    result.current.handleRestoreFocus(new Event("close"));
    expect(other).toHaveFocus();
    other.blur();

    result.current.handleRestoreFocus(new Event("close"));

    expect(document.body).toHaveFocus();
    expect(focusFallback).not.toHaveBeenCalled();
  });

  it("is no longer busy when the session resets during a removal", async () => {
    const services = createTestServices();
    const write = Promise.withResolvers<undefined>();

    const { result } = renderHook(
      () =>
        useIssueEvidenceRemoval({
          successMessage: "Evidence removed",
          canRemove: () => true,
          focusFallback: () => undefined,
        }),
      {
        wrapper: ({ children }) => (
          <ServicesContext.Provider value={services}>
            <button type="button">Remove</button>
            {children}
          </ServicesContext.Provider>
        ),
      },
    );

    const opener = screen.getByRole<HTMLButtonElement>("button", {
      name: "Remove",
    });

    act(() => result.current.open({ id: "entry" }, opener, ["entry"]));

    let removal: Promise<void> | undefined;

    act(() => {
      removal = result.current.remove(async () => write.promise);
    });
    expect(result.current.busy).toBe(true);

    act(() => services.sessionResets.run());
    await act(async () => {
      write.reject(new Error("Refused."));
      await removal;
    });

    expect(result.current.busy).toBe(false);
    expect(result.current.problem).toBeNull();
  });

  it("leaves a newer removal busy when an earlier attempt settles", async () => {
    const services = createTestServices();
    const first = Promise.withResolvers<undefined>();
    const second = Promise.withResolvers<undefined>();

    const { result } = renderHook(
      () =>
        useIssueEvidenceRemoval({
          successMessage: "Evidence removed",
          canRemove: () => true,
          focusFallback: () => undefined,
        }),
      {
        wrapper: ({ children }) => (
          <ServicesContext.Provider value={services}>
            <button type="button">Remove</button>
            {children}
          </ServicesContext.Provider>
        ),
      },
    );

    const opener = screen.getByRole<HTMLButtonElement>("button", {
      name: "Remove",
    });

    act(() => result.current.open({ id: "entry" }, opener, ["entry"]));

    let earlier: Promise<void> | undefined;
    let later: Promise<void> | undefined;

    act(() => {
      earlier = result.current.remove(async () => first.promise);
    });
    act(() => services.sessionResets.run());
    act(() => {
      later = result.current.remove(async () => second.promise);
    });
    await act(async () => {
      first.resolve(undefined);
      await earlier;
    });

    expect(result.current.busy).toBe(true);

    await act(async () => {
      second.resolve(undefined);
      await later;
    });

    expect(result.current.busy).toBe(false);
  });
});
