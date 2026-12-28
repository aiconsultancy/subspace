import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MatchedText } from "./MatchedText.tsx";

describe("matched text", () => {
  it.each([
    // "İ" is two characters long in lower case.
    ["İstanbul launch", "LAUNCH", "launch"],
    ["What it costs (in $)", "(IN $)", "(in $)"],
  ])("marks what was searched for in %s", (text, term, marked) => {
    const { container } = render(<MatchedText text={text} term={term} />);

    expect(screen.getByText(marked).tagName).toBe("MARK");
    expect(container).toHaveTextContent(text);
  });
});
