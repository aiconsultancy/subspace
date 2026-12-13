import { Lexer } from "marked";

const diagramType =
  /^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|journey|gantt|mindmap|timeline|gitGraph|pie|quadrantChart|xychart|requirementDiagram|kanban|sankey|packet|radar|block|architecture|treemap|C4(?:Context|Container|Component|Dynamic|Deployment))\b/u;

/** Apply the renderer's size limit and reserve configuration to the app. */
export function canRenderMermaid(source: string): boolean {
  const text = source.trim();

  return (
    text.length > 0 &&
    text.length <= 50_000 &&
    !text.startsWith("---") &&
    !/%%\s*\{/u.test(text)
  );
}

/** Only an attached Markdown file can be a bare diagram. Keep mixed files in Markdown. */
export function isBareMermaid(source: string): boolean {
  const text = source.trim();

  if (!canRenderMermaid(text)) return false;

  const first = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line !== "" && !line.startsWith("%%"));

  return (
    first !== undefined &&
    diagramType.test(first) &&
    Lexer.lex(text).every(
      (token) =>
        token.type === "paragraph" ||
        token.type === "space" ||
        (token.type === "code" && token.codeBlockStyle === "indented"),
    )
  );
}
