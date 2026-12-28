/** As after a change of page, but not behind a drawer. */
function focusPage() {
  const page = document.querySelector<HTMLElement>("#main");

  if (page?.closest("[aria-hidden='true']") === null)
    page.focus({ preventScroll: true });
}

/**
 * As a dialog closes, gives focus back to the control that opened it, or to
 * the page when that control is off or gone.
 */
export function returnFocus(event: Event, opener: Element | null) {
  event.preventDefault();

  if (opener instanceof HTMLElement) opener.focus();

  if (document.activeElement === document.body) focusPage();
}
