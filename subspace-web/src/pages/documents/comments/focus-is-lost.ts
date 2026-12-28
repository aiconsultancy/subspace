/** Whether the control that had the focus is gone or off, so that the focus is free to move. */
export function focusIsLost() {
  const { activeElement } = document;

  return (
    activeElement === null ||
    activeElement === document.body ||
    activeElement.matches(":disabled")
  );
}
