import { EditorView } from "prosemirror-view";
import { useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button.tsx";

import { actions, createState } from "./commands.ts";
import { LinkDialog } from "./LinkDialog.tsx";
import { linkTarget } from "./links.ts";
import { printDocument } from "./markdown.ts";
import "prosemirror-view/style/prosemirror.css";
import "@/components/content/content.css";
import "./formatted.css";

import type { LinkTarget } from "./links.ts";

interface Props {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled?: boolean;
}

export function FormattedEditor({ value, onChange, disabled = false }: Props) {
  const [link, setLink] = useState<LinkTarget | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const source = useRef(value);
  const notify = useRef(onChange);

  if (disabled && link !== null) setLink(null);

  useLayoutEffect(() => {
    if (!host.current) return;

    const view = new EditorView(host.current, {
      state: createState(source.current),
      attributes: {
        role: "textbox",
        "aria-label": "Formatted content",
        "aria-multiline": "true",
        class:
          "markdown formatted-document overflow-auto rounded-md border p-4 focus-visible:ring-2 focus-visible:ring-ring",
      },
      handleKeyDown(target, event) {
        if (
          !target.editable ||
          event.shiftKey ||
          event.altKey ||
          !(event.metaKey || event.ctrlKey) ||
          event.key.toLowerCase() !== "k"
        )
          return false;
        setLink(linkTarget(target));

        return true;
      },
      handleDOMEvents: {
        paste(target, event) {
          const text = event.clipboardData?.getData("text/plain");
          event.preventDefault();

          if (text && target.editable)
            target.dispatch(target.state.tr.insertText(text));

          return true;
        },
        drop(_, event) {
          event.preventDefault();

          return true;
        },
      },
      dispatchTransaction(transaction) {
        const state = view.state.apply(transaction);
        view.updateState(state);

        // Keep the original Markdown byte-for-byte on selection and mode changes.
        if (transaction.docChanged && view.editable) {
          source.current = printDocument(state.doc);
          notify.current(source.current);
        }
      },
    });

    editor.current = view;

    return () => {
      editor.current = null;
      view.destroy();
    };
  }, []);

  useLayoutEffect(() => {
    notify.current = onChange;

    if (source.current !== value) {
      setLink(null);
      source.current = value;
      editor.current?.updateState(createState(value));
    }
  }, [value, onChange]);

  useLayoutEffect(() => {
    editor.current?.setProps({ editable: () => !disabled });
  }, [disabled]);

  return (
    <div className="min-w-0 space-y-2">
      <fieldset aria-label="Text formatting" className="flex flex-wrap gap-1">
        {actions.map(([label, action]) => (
          <Button
            key={label}
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              const view = editor.current;

              if (!view?.editable) return;
              action(view.state, view.dispatch, view);
              view.focus();
            }}
          >
            {label}
          </Button>
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={() => {
            const view = editor.current;

            if (view?.editable) setLink(linkTarget(view));
          }}
        >
          Link
        </Button>
      </fieldset>
      {link && !disabled ? (
        <LinkDialog
          target={link}
          close={() => {
            setLink(null);
          }}
        />
      ) : null}
      <div ref={host} />
    </div>
  );
}
