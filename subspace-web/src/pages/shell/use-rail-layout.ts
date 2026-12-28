import { useLocation } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";

import { usePhone } from "@/lib/hooks/use-phone.ts";
import { useStoredFlag } from "@/lib/hooks/use-stored-flag.ts";

/**
 * The rail's layout. On desktop the menu button collapses the rail to
 * icons (remembered). On phones the rail is a drawer and the focus moves
 * around it. The drawer is open only on the path where it was opened, so
 * navigating closes it. Escape closes it and returns focus to the menu
 * button; after any change of path, focus moves to the page.
 */
export function useRailLayout() {
  const phone = usePhone();
  const [collapsed, setCollapsed] = useStoredFlag("subspace.rail.collapsed");
  const [openedAt, setOpenedAt] = useState<string | null>(null);
  const mainRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const { pathname } = useLocation();
  const previousPath = useRef(pathname);
  const open = phone && openedAt === pathname;

  useEffect(() => {
    if (previousPath.current === pathname) return;

    previousPath.current = pathname;
    mainRef.current?.focus({ preventScroll: true });
  }, [pathname]);

  // Where focus goes once the drawer has closed (the page is inert until then).
  const focusAfterClose = useRef<"menu" | "main" | null>(null);

  useEffect(() => {
    if (open) {
      closeRef.current?.focus();

      return;
    }

    const target = focusAfterClose.current;

    focusAfterClose.current = null;

    if (target === "menu") menuRef.current?.focus();
    else if (target === "main") mainRef.current?.focus({ preventScroll: true });
  }, [open]);

  const close = useCallback(() => {
    focusAfterClose.current = "menu";
    setOpenedAt(null);
  }, []);

  useEffect(() => {
    if (!open) return;

    const onKeyDown = (event: KeyboardEvent) => {
      // A menu that is open in the drawer takes the key first.
      if (event.key === "Escape" && !event.defaultPrevented) close();
    };

    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  const onNavigate = useCallback(() => {
    if (!open) return;

    focusAfterClose.current = "main";
    setOpenedAt(null);
  }, [open]);

  const onMenu = useCallback(() => {
    if (phone) setOpenedAt(open ? null : pathname);
    else setCollapsed(!collapsed);
  }, [phone, open, pathname, collapsed, setCollapsed]);

  return {
    phone,
    collapsed,
    open,
    menuExpanded: !collapsed,
    close,
    onMenu,
    onNavigate,
    mainRef,
    menuRef,
    closeRef,
  };
}
