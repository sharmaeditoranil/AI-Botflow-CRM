"use client";

import { createContext, useContext, useCallback, useEffect, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { AuthProvider, useAuth } from "@/hooks/use-auth";
import { Sidebar } from "@/components/layout/sidebar";
import { Header } from "@/components/layout/header";
import { AccountAccessAlert } from "@/components/layout/account-access-alert";
import { PresenceHeartbeat } from "@/components/presence/presence-heartbeat";
import { BrowserNotificationsListener } from "@/components/notifications/browser-notifications-listener";
import { UnreadBadgeSync } from "@/components/notifications/unread-badge-sync";
import { MobileBottomNav } from "@/components/layout/mobile-bottom-nav";
import { cn } from "@/lib/utils";

interface DashboardShellContextValue {
  openSidebar: () => void;
  closeSidebar: () => void;
  sidebarOpen: boolean;
  sidebarCollapsed: boolean;
  toggleSidebarCollapsed: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
}

const SIDEBAR_COLLAPSED_STORAGE_KEY = "aibotflow.sidebar.collapsed";

const DashboardShellContext = createContext<DashboardShellContextValue>({
  openSidebar: () => {},
  closeSidebar: () => {},
  sidebarOpen: false,
  sidebarCollapsed: true,
  toggleSidebarCollapsed: () => {},
  setSidebarCollapsed: () => {},
});

export const useDashboardShell = () => useContext(DashboardShellContext);

// Auth-gated dashboard shell. Extracted from the layout so the layout
// itself can stay a server component and export metadata (noindex) —
// client components can't export Next's metadata object.

function DashboardShellInner({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const isInbox = pathname?.startsWith("/inbox");
  const t = useTranslations("DashboardShell");

  // Sidebar drawer state — only used on mobile (< lg). On lg+ the sidebar is
  // always visible and this stays at `false` (ignored by the component).
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const openSidebar = useCallback(() => setSidebarOpen(true), []);

  // Slim icon-only sidebar state (default true = slim rail showing icons/logo).
  // Works on both desktop/web and mobile drawer, persisted in localStorage.
  const [sidebarCollapsed, setSidebarCollapsedState] = useState<boolean>(true);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
      if (saved === "false") {
        setSidebarCollapsedState(false);
      } else if (saved === "true") {
        setSidebarCollapsedState(true);
      }
    } catch {
      // Ignore storage access errors in restricted webviews.
    }
  }, []);

  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setSidebarCollapsedState(collapsed);
    try {
      window.localStorage.setItem(
        SIDEBAR_COLLAPSED_STORAGE_KEY,
        collapsed ? "true" : "false"
      );
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsedState((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(
          SIDEBAR_COLLAPSED_STORAGE_KEY,
          next ? "true" : "false"
        );
      } catch {
        // Ignore storage errors.
      }
      return next;
    });
  }, []);

  // Keyboard shortcut: Cmd/Ctrl + B toggles slim/expanded sidebar
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        toggleSidebarCollapsed();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebarCollapsed]);

  useEffect(() => {
    if (!loading && !user) {
      router.push("/login");
    }
  }, [user, loading, router]);

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          <p className="text-sm text-muted-foreground">{t("loading")}</p>
        </div>
      </div>
    );
  }

  if (!user) return null;

  return (
    <DashboardShellContext.Provider
      value={{
        openSidebar,
        closeSidebar,
        sidebarOpen,
        sidebarCollapsed,
        toggleSidebarCollapsed,
        setSidebarCollapsed,
      }}
    >
      <div className="flex h-dvh max-h-dvh overflow-hidden bg-background">
        {/* Reports this tab's online/away presence once we know a user is
            signed in. Headless — renders nothing. */}
        <PresenceHeartbeat />
        {/* Desktop alerts for new customer messages (opt-in via Settings →
            Your profile). Headless — renders nothing. */}
        <BrowserNotificationsListener />
        {/* Live unread message count badge across Android app icon, Mac Dock,
            Windows Taskbar overlay, PWA icon, browser tab title & favicon. */}
        <UnreadBadgeSync />
        <Sidebar
          open={sidebarOpen}
          onClose={closeSidebar}
          collapsed={sidebarCollapsed}
          onToggleCollapse={toggleSidebarCollapsed}
        />
        <div className="flex flex-1 flex-col overflow-hidden min-w-0 max-w-full">
          <Header
            onOpenSidebar={openSidebar}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebarCollapsed={toggleSidebarCollapsed}
          />
          {/* Inbox manages its own split-pane layouts; standard pages get padding & vertical scroll. */}
          <main
            className={cn(
              "flex-1 min-w-0 max-w-full min-h-0",
              isInbox
                ? "overflow-hidden p-0"
                : "overflow-y-auto overscroll-y-contain [touch-action:pan-y] [-webkit-overflow-scrolling:touch] p-4 sm:p-6 pb-24 lg:pb-6"
            )}
          >
            {/* Above every page: writes are being rejected and here's why.
                Renders nothing unless the account/role failed to resolve. */}
            <AccountAccessAlert />
            {children}
          </main>
          {/* Render mobile bottom nav for non-inbox pages */}
          {!isInbox && <MobileBottomNav onOpenMenu={openSidebar} />}
        </div>
      </div>
    </DashboardShellContext.Provider>
  );
}

export function DashboardShell({ children }: { children: React.ReactNode }) {
  return (
    <AuthProvider>
      <DashboardShellInner>{children}</DashboardShellInner>
    </AuthProvider>
  );
}
