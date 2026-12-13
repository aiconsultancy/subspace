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
});
