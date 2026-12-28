import { act, renderHook, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ServicesContext } from "@/app/services-context.ts";
import { createTestServices } from "@/test/services.ts";

import { useIssueEvidenceRemoval } from "./use-issue-evidence-removal.ts";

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
      write.resolve(undefined);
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
