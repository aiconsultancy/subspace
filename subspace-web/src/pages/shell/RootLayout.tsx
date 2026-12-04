import { HeadContent, Outlet } from "@tanstack/react-router";

/** The frame around every page: head tags, then the matched route. */
export function RootLayout() {
  return (
    <>
      <HeadContent />
      <Outlet />
    </>
  );
}
