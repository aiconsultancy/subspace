/**
 * The dialog on top, if one is open. It covers the page, which then takes no
 * files, wherever focus is: a click beside a confirmation leaves it nowhere.
 */
export function openDialog() {
  return [
    ...document.querySelectorAll(
      ":is(dialog[open], [role='dialog'], [role='alertdialog']):not([data-state='closed'])",
    ),
  ].at(-1);
}
