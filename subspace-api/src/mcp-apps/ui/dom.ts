/**
 * A tiny element builder. Text always goes in as text nodes; nothing here sets HTML from a
 * string, so API text cannot inject markup.
 */

export type Child = Node | string | number | null | undefined | false | Child[];

type Handler<E extends Event = Event> = (event: E) => void;

export type Props = {
  class?: string | Array<string | false | null | undefined>;
  /** Marks the element for focus restoration across redraws. */
  key?: string;
  onClick?: Handler<MouseEvent>;
  onInput?: Handler<Event>;
  onKeydown?: Handler<KeyboardEvent>;
  onSubmit?: Handler<SubmitEvent>;
  [attribute: string]: unknown;
};

function append(parent: Node, child: Child) {
  if (child === null || child === undefined || child === false) return;
  if (Array.isArray(child)) {
    for (const nested of child) append(parent, nested);
    return;
  }
  parent.appendChild(
    typeof child === "string" || typeof child === "number"
      ? document.createTextNode(String(child))
      : child,
  );
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Props | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name === "class") {
      const names = Array.isArray(value) ? value.filter(Boolean).join(" ") : String(value);
      if (names) element.className = names;
    } else if (name === "key") {
      element.dataset.key = String(value);
    } else if (name.startsWith("on") && typeof value === "function") {
      element.addEventListener(name.slice(2).toLowerCase(), value as EventListener);
    } else if (value === true) {
      element.setAttribute(name, "");
    } else {
      element.setAttribute(name, String(value));
    }
  }
  append(element, children);
  return element;
}

/** Redraw `root` and put focus back on the control that had it, or on `focusKey`. */
export function redraw(root: HTMLElement, content: Node, focusKey: string | null) {
  const active = document.activeElement;
  const activeKey =
    active instanceof HTMLElement && root.contains(active) ? (active.dataset.key ?? null) : null;
  const notes =
    active instanceof HTMLTextAreaElement && root.contains(active)
      ? { start: active.selectionStart, end: active.selectionEnd }
      : null;
  root.replaceChildren(content);
  const key = focusKey ?? activeKey;
  if (!key) return;
  const target = root.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
  if (!target) return;
  target.focus({ preventScroll: focusKey === null });
  if (notes && target instanceof HTMLTextAreaElement && focusKey === null)
    target.setSelectionRange(notes.start, notes.end);
}
