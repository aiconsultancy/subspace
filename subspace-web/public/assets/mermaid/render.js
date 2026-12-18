// Treat diagrams as untrusted. Run only inside the opaque-origin renderer.
if (
  window.origin === "null" &&
  window.parent !== window &&
  window.mermaid !== undefined
) {
  const { port1, port2 } = new MessageChannel();
  let nextId = 0;

  port1.addEventListener("message", async ({ data }) => {
    const id = data?.id;
    const source = data?.source;
    const theme = data?.theme;

    try {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        htmlLabels: false,
        maxEdges: 300,
        maxTextSize: 50_000,
        theme: theme === "dark" ? "dark" : "default",
      });

      const { svg } = await window.mermaid.render(
        `diagram-${++nextId}`,
        source,
      );
      const root = new DOMParser().parseFromString(
        svg,
        "image/svg+xml",
      ).documentElement;
      const { width, height } = root.viewBox.baseVal;

      // Preserve the diagram's natural size so wider ones can scroll.
      if (width > 0 && height > 0) {
        root.setAttribute("width", String(width));
        root.setAttribute("height", String(height));
      }
      port1.postMessage({
        id,
        diagram: {
          svg: new XMLSerializer().serializeToString(root),
          title:
            root
              .querySelector(":scope > title")
              ?.textContent?.trim()
              .slice(0, 200) ?? "",
          description:
            root
              .querySelector(":scope > desc")
              ?.textContent?.trim()
              .slice(0, 2000) ?? "",
        },
      });
    } catch {
      port1.postMessage({ id, diagram: null });
    } finally {
      document.body.replaceChildren();
    }
  });
  port1.start();
  window.parent.postMessage("mermaid-ready", window.location.origin, [port2]);
}
