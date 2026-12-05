"use client";

import { useEffect, useState, useCallback } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { useTotalUnread } from "@/hooks/use-total-unread";
import {
  LogOut,
  Menu,
  Settings as SettingsIcon,
  UserCircle,
  ChevronRight,
  PanelLeftOpen,
  PanelLeftClose,
  Maximize2,
  Minimize2,
} from "lucide-react";
import { BrandLogo } from "@/components/brand/brand-logo";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ModeToggle } from "@/components/layout/mode-toggle";
import { WalletPill } from "@/components/wallet/wallet-pill";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";

const pageTitles: Record<string, string> = {
  "/dashboard": "dashboard",
  "/inbox": "inbox",
  "/notifications": "notifications",
  "/contacts": "contacts",
  "/pipelines": "pipelines",
  "/broadcasts": "broadcasts",
  "/automations": "automations",
  "/flows": "flows",
  "/agents": "agents",
  "/gmb": "gmb",
  "/profile": "profile",
  "/billing": "billing",
  "/settings": "settings",
};

function getPageTitleKey(pathname: string): string {
  if (pageTitles[pathname]) return pageTitles[pathname];
  const match = Object.entries(pageTitles).find(([path]) =>
    pathname.startsWith(path)
  );
  return match ? match[1] : "dashboard";
}

interface HeaderProps {
  onOpenSidebar?: () => void;
  sidebarCollapsed?: boolean;
  onToggleSidebarCollapsed?: () => void;
}

export function Header({
  onOpenSidebar,
  sidebarCollapsed = true,
  onToggleSidebarCollapsed,
}: HeaderProps) {
  const t = useTranslations("Header");
  const pathname = usePathname();
  const { profile, signOut } = useAuth();
  const totalUnread = useTotalUnread();
  const titleKey = getPageTitleKey(pathname);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);

  useEffect(() => {
    const doc = document as Document & {
      webkitFullscreenEnabled?: boolean;
      webkitFullscreenElement?: Element | null;
    };
    const supported = Boolean(
      doc.fullscreenEnabled ||
        doc.webkitFullscreenEnabled ||
        document.documentElement.requestFullscreen
    );
    setCanFullscreen(supported);

    const onChange = () => {
      setIsFullscreen(Boolean(doc.fullscreenElement || doc.webkitFullscreenElement));
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    onChange();
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      const doc = document as Document & {
        webkitFullscreenElement?: Element | null;
        webkitExitFullscreen?: () => Promise<void> | void;
      };
      const el = document.documentElement as HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void> | void;
      };
      if (doc.fullscreenElement || doc.webkitFullscreenElement) {
        if (doc.exitFullscreen) {
          await doc.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await doc.webkitExitFullscreen();
        }
      } else if (el.requestFullscreen) {
        await el.requestFullscreen();
      } else if (el.webkitRequestFullscreen) {
        await el.webkitRequestFullscreen();
      }
    } catch {
      // Ignore user-gesture or webview fullscreen restrictions.
    }
  }, []);

  const initial =
    profile?.full_name?.charAt(0)?.toUpperCase() ??
    profile?.email?.charAt(0)?.toUpperCase() ??
    "U";

  const isInbox = pathname?.startsWith("/inbox");

  return (
    <header
      className={cn(
        "h-15 shrink-0 items-center justify-between gap-3 border-b border-border/60 bg-background/80 backdrop-blur-md px-4 lg:px-6 transition-all",
        isInbox ? "hidden lg:flex" : "flex"
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        {/* Mobile Hamburger */}
        <button
          type="button"
          onClick={onOpenSidebar}
          aria-label={t("openMenu")}
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-border/50 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:hidden"
        >
          <Menu className="h-4 w-4" />
        </button>

        {/* Desktop Sidebar Slim / Expand Toggle */}
        {onToggleSidebarCollapsed && (
          <button
            type="button"
            onClick={onToggleSidebarCollapsed}
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={sidebarCollapsed ? "Expand sidebar (⌘B)" : "Slim icon sidebar (⌘B)"}
            className="hidden lg:flex h-8 w-8 items-center justify-center rounded-xl border border-border/50 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
        )}

        <Link
          href="/inbox"
          className="relative flex items-center gap-2 lg:hidden"
          aria-label="Inbox"
        >
          <BrandLogo size={24} />
          {totalUnread > 0 && (
            <span className="absolute -top-1.5 -right-2 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-[9px] font-bold leading-none text-white ring-2 ring-background shadow-xs">
              {totalUnread > 99 ? "99+" : totalUnread}
            </span>
          )}
        </Link>

        {/* Page Title & Breadcrumb */}
        <div className="flex items-center gap-2">
          <span className="hidden sm:inline text-xs font-medium text-muted-foreground/70">
            Aibotflow
          </span>
          <ChevronRight className="hidden sm:inline size-3 text-muted-foreground/40" />
          <h1 className="truncate text-sm font-semibold tracking-tight text-foreground sm:text-base">
            {t(titleKey as string)}
          </h1>
        </div>

        {/* Live System Status Indicator */}
        <div className="hidden md:flex items-center gap-1.5 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-400">
          <span className="size-1.5 rounded-full bg-emerald-400 animate-pulse" />
          <span>Realtime Active</span>
        </div>
      </div>

      <div className="flex items-center gap-2 sm:gap-3">
        {/* Prepaid Wallet Credits Widget */}
        <WalletPill />

        {/* Fullscreen View Toggle */}
        {canFullscreen && (
          <button
            type="button"
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
            title={isFullscreen ? "Exit full screen" : "Full screen view"}
            className="flex h-8 w-8 items-center justify-center rounded-xl border border-border/50 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {isFullscreen ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>
        )}

        {/* Theme mode toggle */}
        <ModeToggle />

        {/* User profile dropdown trigger */}
        <DropdownMenu>
          <DropdownMenuTrigger
            className="flex items-center gap-2 rounded-xl border border-border/40 p-1 transition-all hover:bg-muted/70 focus:outline-none data-popup-open:bg-muted/70 sm:gap-2.5 sm:px-2"
            aria-label={t("openAccountMenu")}
          >
            <Avatar className="size-7 ring-1 ring-border/50">
              {profile?.avatar_url ? (
                <AvatarImage
                  src={profile.avatar_url}
                  alt={profile.full_name ?? t("defaultAvatar")}
                />
              ) : null}
              <AvatarFallback className="bg-primary/15 text-xs font-bold text-primary">
                {initial}
              </AvatarFallback>
            </Avatar>
            <span className="hidden text-xs font-medium text-foreground sm:inline max-w-32 truncate">
              {profile?.full_name ?? t("defaultUser")}
            </span>
          </DropdownMenuTrigger>

          <DropdownMenuContent
            align="end"
            sideOffset={8}
            className="min-w-56 bg-popover text-popover-foreground ring-border shadow-xl rounded-xl"
          >
            <div className="px-3 py-2">
              <p className="truncate text-xs font-semibold text-foreground">
                {profile?.full_name ?? t("defaultUser")}
              </p>
              <p className="truncate text-[10px] text-muted-foreground">
                {profile?.email ?? ""}
              </p>
            </div>
            <DropdownMenuSeparator className="bg-border/60" />
            <DropdownMenuItem
              render={
                <Link
                  href="/profile"
                  className="text-popover-foreground focus:bg-accent focus:text-accent-foreground cursor-pointer"
                />
              }
            >
              <UserCircle className="size-4 text-primary" />
              <span>My Profile</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              render={
                <Link
                  href="/settings"
                  className="text-popover-foreground focus:bg-accent focus:text-accent-foreground cursor-pointer"
                />
              }
            >
              <SettingsIcon className="size-4" />
              <span>{t("settings")}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator className="bg-border/60" />
            <DropdownMenuItem
              onClick={signOut}
              className="text-destructive focus:bg-destructive/10 focus:text-destructive cursor-pointer"
            >
              <LogOut className="size-4" />
              <span>Sign out</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
