"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks/use-auth";
import { useTotalUnread } from "@/hooks/use-total-unread";
import { useUnreadNotifications } from "@/hooks/use-unread-notifications";
import {
  Bell,
  Bot,
  Crown,
  GitBranch,
  LayoutDashboard,
  LogOut,
  MessageSquare,
  Radio,
  Settings,
  Shield,
  ShieldAlert,
  CreditCard,
  User,
  UserCircle,
  UserCog,
  Users,
  UsersRound,
  Workflow,
  Smartphone,
  Monitor,
  Laptop,
  Download,
  ChevronUp,
  ChevronLeft,
  PanelLeftClose,
  X,
  Zap,
  Store,
  Sparkles,
  ChevronRight,
} from "lucide-react";
import type { AccountRole } from "@/lib/auth/roles";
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
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useTranslations } from "next-intl";

const ROLE_CHIP: Record<
  AccountRole,
  { icon: typeof Crown; labelKey: string; className: string }
> = {
  owner: {
    icon: Crown,
    labelKey: "roleOwner",
    className: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  },
  admin: {
    icon: Shield,
    labelKey: "roleAdmin",
    className: "border-primary/40 bg-primary/10 text-primary",
  },
  agent: {
    icon: UserCog,
    labelKey: "roleAgent",
    className: "border-border bg-muted text-foreground",
  },
  viewer: {
    icon: User,
    labelKey: "roleViewer",
    className: "border-border bg-card text-muted-foreground",
  },
};

interface NavItem {
  href: string;
  labelKey: string;
  icon: typeof LayoutDashboard;
  beta?: boolean;
  badge?: string;
}

interface NavGroup {
  id: string;
  titleKey: string;
  items: NavItem[];
}

const navGroups: NavGroup[] = [
  {
    id: "overview",
    titleKey: "navOverview",
    items: [
      { href: "/dashboard", labelKey: "dashboard", icon: LayoutDashboard },
      { href: "/notifications", labelKey: "notifications", icon: Bell },
    ],
  },
  {
    id: "crm",
    titleKey: "navCrm",
    items: [
      { href: "/inbox", labelKey: "inbox", icon: MessageSquare },
      { href: "/contacts", labelKey: "contacts", icon: Users },
      { href: "/pipelines", labelKey: "pipelines", icon: GitBranch },
    ],
  },
  {
    id: "ai",
    titleKey: "navAi",
    items: [
      { href: "/broadcasts", labelKey: "broadcasts", icon: Radio },
      { href: "/automations", labelKey: "automations", icon: Zap },
      { href: "/flows", labelKey: "flows", icon: Workflow },
      { href: "/agents", labelKey: "aiAgents", icon: Bot },
    ],
  },
  {
    id: "growth",
    titleKey: "navGrowth",
    items: [
      { href: "/gmb", labelKey: "gmb", icon: Store, badge: "New" },
    ],
  },
  {
    id: "account",
    titleKey: "navAccount",
    items: [
      { href: "/profile", labelKey: "profile", icon: UserCircle },
      { href: "/billing", labelKey: "billing", icon: CreditCard },
      { href: "/settings", labelKey: "settings", icon: Settings },
    ],
  },
];

interface SidebarProps {
  open?: boolean;
  onClose?: () => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}

export function Sidebar({
  open = false,
  onClose,
  collapsed = true,
  onToggleCollapse,
}: SidebarProps) {
  const t = useTranslations("Sidebar");
  const pathname = usePathname();
  const { profile, profileLoading, account, accountRole, isSuperAdmin, signOut } = useAuth();
  const totalUnread = useTotalUnread();
  const unreadNotifications = useUnreadNotifications();

  const showAccountStrip =
    !profileLoading &&
    !!account?.name &&
    account.name !== profile?.full_name;

  useEffect(() => {
    onClose?.();
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose?.();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  return (
    <>
      {/* Mobile Backdrop */}
      <button
        type="button"
        aria-label={t("closeMenu")}
        onClick={onClose}
        className={cn(
          "fixed inset-0 z-40 bg-background/80 backdrop-blur-sm transition-opacity lg:hidden",
          open ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"
        )}
      />

      {/* Main Sidebar Shell */}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex h-full flex-col border-r border-border/70 bg-card/95 backdrop-blur-md",
          "transition-[transform,width] duration-200 ease-out will-change-transform shadow-lg lg:shadow-none",
          collapsed ? "w-[68px]" : "w-64 lg:w-[252px]",
          open ? "translate-x-0" : "-translate-x-full",
          "lg:relative lg:z-20 lg:translate-x-0"
        )}
        aria-label={t("primaryNav")}
      >
        {/* Floating Slim / Expand Toggle Pill on Sidebar Edge (Desktop + Open Mobile Drawer) */}
        {onToggleCollapse && (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand sidebar (⌘B)" : "Collapse sidebar (⌘B)"}
            className={cn(
              "absolute -right-3 top-[18px] z-30 h-6 w-6 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-md transition-all hover:scale-105 hover:border-primary/50 hover:bg-accent hover:text-primary",
              open ? "flex" : "hidden lg:flex"
            )}
          >
            {collapsed ? (
              <ChevronRight className="h-3.5 w-3.5" />
            ) : (
              <ChevronLeft className="h-3.5 w-3.5" />
            )}
          </button>
        )}

        <TooltipProvider delay={120}>
          {/* Brand Header */}
          <div
            className={cn(
              "flex h-15 shrink-0 items-center border-b border-border/60",
              collapsed ? "justify-center px-2" : "justify-between px-4"
            )}
          >
            {collapsed ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={onToggleCollapse}
                      aria-label="Expand sidebar"
                      className="group relative flex h-10 w-10 items-center justify-center rounded-xl transition-all duration-150 hover:bg-muted/80 hover:scale-105 focus:outline-none"
                    />
                  }
                >
                  <BrandLogo size={32} variant="glow" priority />
                  {totalUnread > 0 && (
                    <span
                      aria-label={t("unreadConversations", { count: totalUnread })}
                      title={`${totalUnread} unread message${totalUnread === 1 ? "" : "s"}`}
                      className="absolute -top-1 -right-1 flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-red-500 px-1 text-[9px] font-bold leading-none text-white ring-2 ring-card shadow-sm"
                    >
                      {totalUnread > 99 ? "99+" : totalUnread}
                    </span>
                  )}
                </TooltipTrigger>
                <TooltipContent side="right" sideOffset={10}>
                  <span className="font-semibold">{t("title")}</span>
                  <span className="text-background/70">• Click to expand</span>
                </TooltipContent>
              </Tooltip>
            ) : (
              <>
                <Link
                  href="/dashboard"
                  className="group flex min-w-0 items-center gap-3 transition-transform duration-150 hover:scale-[1.01]"
                >
                  <div className="relative flex shrink-0 items-center justify-center">
                    <BrandLogo size={32} variant="glow" priority />
                    {totalUnread > 0 && (
                      <span
                        aria-label={t("unreadConversations", { count: totalUnread })}
                        title={`${totalUnread} unread message${totalUnread === 1 ? "" : "s"}`}
                        className="absolute -top-1.5 -right-1.5 flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-red-500 px-1 text-[9px] font-bold leading-none text-white ring-2 ring-card shadow-sm"
                      >
                        {totalUnread > 99 ? "99+" : totalUnread}
                      </span>
                    )}
                  </div>
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate text-sm font-bold tracking-tight text-foreground group-hover:text-primary transition-colors">
                      {t("title")}
                    </span>
                    <span className="truncate text-[10px] font-medium tracking-wide uppercase text-muted-foreground/80">
                      AI CRM Platform
                    </span>
                  </div>
                </Link>
                <div className="flex shrink-0 items-center gap-1">
                  {onToggleCollapse && (
                    <button
                      type="button"
                      onClick={onToggleCollapse}
                      aria-label="Collapse sidebar"
                      title="Slim icon mode"
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <PanelLeftClose className="h-4 w-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onClose}
                    aria-label={t("closeMenu")}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground lg:hidden"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Categorized Navigation */}
          <nav
            className={cn(
              "flex-1 overflow-y-auto [scrollbar-width:thin]",
              collapsed ? "px-2 py-3 space-y-2" : "px-3 py-3 space-y-4"
            )}
          >
            {navGroups.map((group, groupIdx) => (
              <div key={group.id} className={cn(collapsed ? "space-y-1" : "space-y-1")}>
                {collapsed ? (
                  groupIdx > 0 && (
                    <div
                      aria-hidden="true"
                      className="mx-auto my-2 h-px w-6 bg-border/60"
                    />
                  )
                ) : (
                  <div className="px-3 pt-1 pb-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground/60 select-none">
                    {t(group.titleKey as string)}
                  </div>
                )}
                <ul className="flex flex-col gap-0.5">
                  {group.items.map((item) => {
                    const isActive =
                      pathname === item.href ||
                      (item.href !== "/dashboard" && pathname.startsWith(item.href));

                    const showInboxUnreadCount =
                      item.href === "/inbox" && totalUnread > 0;

                    const showNotificationBadge =
                      item.href === "/notifications" && unreadNotifications > 0;

                    const label = t(item.labelKey as string);

                    if (collapsed) {
                      return (
                        <li key={item.href} className="flex justify-center">
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Link
                                  href={item.href}
                                  aria-label={label}
                                  className={cn(
                                    "group/nav relative flex h-10 w-10 items-center justify-center rounded-xl transition-all duration-150",
                                    isActive
                                      ? "bg-primary/15 text-primary font-semibold shadow-xs"
                                      : "text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                                  )}
                                />
                              }
                            >
                              {isActive && (
                                <span className="absolute -left-2 top-2 bottom-2 w-1 rounded-r-full bg-primary" />
                              )}

                              <item.icon
                                className={cn(
                                  "h-[18px] w-[18px] shrink-0 transition-colors",
                                  isActive
                                    ? "text-primary"
                                    : "text-muted-foreground group-hover/nav:text-foreground"
                                )}
                              />

                              {item.badge && !showInboxUnreadCount && !showNotificationBadge && (
                                <span
                                  aria-hidden="true"
                                  className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400"
                                />
                              )}

                              {showInboxUnreadCount && (
                                <span
                                  aria-label={t("unreadConversations", { count: totalUnread })}
                                  className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-emerald-500 px-1 text-[9px] font-bold leading-none text-white ring-2 ring-card shadow-xs"
                                >
                                  {totalUnread > 99 ? "99+" : totalUnread}
                                </span>
                              )}

                              {showNotificationBadge && (
                                <span
                                  aria-label={t("unreadNotifications", { count: unreadNotifications })}
                                  className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold leading-none text-primary-foreground ring-2 ring-card"
                                >
                                  {unreadNotifications > 9 ? "9+" : unreadNotifications}
                                </span>
                              )}
                            </TooltipTrigger>
                            <TooltipContent side="right" sideOffset={10}>
                              <span>{label}</span>
                              {item.badge && (
                                <span className="rounded-full bg-emerald-500/20 px-1.5 py-0.2 text-[9px] font-semibold uppercase text-emerald-300">
                                  {item.badge}
                                </span>
                              )}
                              {showInboxUnreadCount && (
                                <span className="rounded-full bg-emerald-500 px-1.5 py-0.2 text-[9px] font-bold text-white">
                                  {totalUnread > 99 ? "99+" : totalUnread}
                                </span>
                              )}
                              {showNotificationBadge && (
                                <span className="rounded-full bg-primary px-1.5 py-0.2 text-[9px] font-bold text-primary-foreground">
                                  {unreadNotifications > 9 ? "9+" : unreadNotifications}
                                </span>
                              )}
                            </TooltipContent>
                          </Tooltip>
                        </li>
                      );
                    }

                    return (
                      <li key={item.href}>
                        <Link
                          href={item.href}
                          className={cn(
                            "group/nav relative flex items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium transition-all duration-150",
                            isActive
                              ? "bg-primary/15 text-primary font-semibold shadow-xs"
                              : "text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                          )}
                        >
                          {/* Active indicator bar */}
                          {isActive && (
                            <span className="absolute left-0 top-1.5 bottom-1.5 w-1 rounded-r-full bg-primary" />
                          )}

                          <item.icon
                            className={cn(
                              "h-4 w-4 shrink-0 transition-colors",
                              isActive
                                ? "text-primary"
                                : "text-muted-foreground group-hover/nav:text-foreground"
                            )}
                          />
                          <span className="flex-1 truncate">{label}</span>

                          {/* Beta / New Pill */}
                          {item.beta && (
                            <span
                              aria-label={t("beta")}
                              className="rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.2 text-[9px] font-semibold uppercase tracking-wider text-amber-300"
                            >
                              {t("beta")}
                            </span>
                          )}

                          {item.badge && (
                            <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.2 text-[9px] font-semibold uppercase tracking-wider text-emerald-400">
                              {item.badge}
                            </span>
                          )}

                          {/* Unread Inbox Messages Count (WhatsApp-style badge) */}
                          {showInboxUnreadCount && (
                            <span
                              aria-label={t("unreadConversations", { count: totalUnread })}
                              className="flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-emerald-500 px-1.5 text-[10px] font-bold leading-none text-white shadow-xs"
                            >
                              {totalUnread > 99 ? "99+" : totalUnread}
                            </span>
                          )}

                          {/* Unread Notifications Count */}
                          {showNotificationBadge && (
                            <span
                              aria-label={t("unreadNotifications", { count: unreadNotifications })}
                              className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground"
                            >
                              {unreadNotifications > 9 ? "9+" : unreadNotifications}
                            </span>
                          )}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}

            {/* Super Admin Nav if applicable */}
            {isSuperAdmin && (
              <div className={cn("pt-2 border-t border-border/50", collapsed && "flex justify-center")}>
                {collapsed ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Link
                          href="/super-admin"
                          aria-label="Super Admin"
                          className={cn(
                            "flex h-10 w-10 items-center justify-center rounded-xl transition-all duration-150",
                            pathname.startsWith("/super-admin")
                              ? "bg-amber-500/20 text-amber-300 shadow-xs"
                              : "text-amber-400 hover:bg-amber-500/10"
                          )}
                        />
                      }
                    >
                      <ShieldAlert className="h-[18px] w-[18px] shrink-0 text-amber-400" />
                    </TooltipTrigger>
                    <TooltipContent side="right" sideOffset={10}>
                      Super Admin
                    </TooltipContent>
                  </Tooltip>
                ) : (
                  <Link
                    href="/super-admin"
                    className={cn(
                      "flex items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-semibold transition-all duration-150",
                      pathname.startsWith("/super-admin")
                        ? "bg-amber-500/20 text-amber-300 shadow-xs"
                        : "text-amber-400 hover:bg-amber-500/10"
                    )}
                  >
                    <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400" />
                    <span>Super Admin</span>
                  </Link>
                )}
              </div>
            )}
          </nav>

          {/* Footer & User Workspace Box */}
          <div
            className={cn(
              "shrink-0 border-t border-border/60 bg-muted/20",
              collapsed ? "flex flex-col items-center gap-2 p-2" : "p-3 space-y-2"
            )}
          >
            {/* Account name display (expanded only) */}
            {!collapsed && showAccountStrip && account?.name ? (
              <div className="flex items-center justify-between gap-1.5 px-2 py-1 text-xs text-muted-foreground bg-muted/40 rounded-lg">
                <div className="flex items-center gap-1.5 min-w-0">
                  <UsersRound className="size-3 shrink-0 text-muted-foreground/70" />
                  <span className="truncate font-medium text-[11px]" title={account.name}>
                    {account.name}
                  </span>
                </div>
                {accountRole ? (
                  (() => {
                    const meta = ROLE_CHIP[accountRole];
                    const Icon = meta.icon;
                    return (
                      <span
                        className={`inline-flex shrink-0 items-center gap-0.5 rounded-full border px-1.5 py-0.2 text-[9px] font-semibold uppercase tracking-wider ${meta.className}`}
                      >
                        <Icon className="size-2.5" />
                        {t(meta.labelKey as string)}
                      </span>
                    );
                  })()
                ) : null}
              </div>
            ) : null}

            {/* Trial banner */}
            {account?.subscription_status === "trialing" && account?.trial_ends_at && (
              collapsed ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Link
                        data-store-hide
                        href="/billing"
                        aria-label="Free Trial — Upgrade"
                        className="flex h-10 w-10 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/15 text-amber-400 transition-colors hover:border-amber-500/50 hover:bg-amber-500/20"
                      />
                    }
                  >
                    <Sparkles className="size-4" />
                  </TooltipTrigger>
                  <TooltipContent side="right" sideOffset={10}>
                    Free Trial • Upgrade
                  </TooltipContent>
                </Tooltip>
              ) : (
                <Link
                  data-store-hide
                  href="/billing"
                  className="flex items-center justify-between rounded-xl border border-amber-500/30 bg-gradient-to-r from-amber-500/15 to-transparent px-2.5 py-1.5 text-xs text-amber-300 transition-colors hover:border-amber-500/50"
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Sparkles className="size-3 text-amber-400 shrink-0" />
                    <span className="font-semibold text-[11px] truncate">Free Trial</span>
                  </div>
                  <span className="rounded-md bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-bold text-amber-300">
                    Upgrade →
                  </span>
                </Link>
              )
            )}

            {/* Download AI Botflow App Dropdown */}
            <DropdownMenu>
              {collapsed ? (
                <DropdownMenuTrigger
                  title="Download - AI Botflow App"
                  aria-label="Download - AI Botflow App"
                  className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-500 transition-all hover:border-emerald-500/50 hover:bg-emerald-500/20 focus:outline-none data-popup-open:border-emerald-500/50 data-popup-open:bg-emerald-500/25 dark:text-emerald-400"
                >
                  <Download className="size-4" />
                </DropdownMenuTrigger>
              ) : (
                <DropdownMenuTrigger className="group flex w-full items-center justify-between rounded-xl border border-emerald-500/30 bg-gradient-to-r from-emerald-500/15 via-emerald-500/5 to-transparent px-2.5 py-2 text-left transition-all hover:border-emerald-500/50 hover:from-emerald-500/20 focus:outline-none data-popup-open:border-emerald-500/50 data-popup-open:from-emerald-500/20">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-500 dark:text-emerald-400">
                      <Download className="size-3.5" />
                    </div>
                    <div className="min-w-0">
                      <p className="truncate text-[11px] font-semibold text-foreground">
                        Download - AI Botflow App
                      </p>
                      <p className="truncate text-[9px] text-muted-foreground">
                        Mobile • Windows • Mac
                      </p>
                    </div>
                  </div>
                  <ChevronUp className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-popup-open:rotate-180" />
                </DropdownMenuTrigger>
              )}
              <DropdownMenuContent
                align="end"
                side={collapsed ? "right" : "top"}
                sideOffset={collapsed ? 10 : 8}
                className="min-w-60 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-xl"
              >
                <div className="px-2.5 py-1.5">
                  <p className="text-[11px] font-semibold text-foreground">
                    Download AI Botflow App
                  </p>
                  <p className="text-[10px] text-muted-foreground">
                    Choose your device to start download
                  </p>
                </div>
                <DropdownMenuSeparator className="my-1 bg-border/60" />
                <DropdownMenuItem
                  render={
                    <a
                      href="/downloads/ai-botflow-crm.apk?v=1.1"
                      download="AI-Botflow-CRM-v1.1.apk"
                      onClick={onClose}
                      className="flex items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-popover-foreground focus:bg-accent focus:text-accent-foreground cursor-pointer"
                    />
                  }
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-500">
                      <Smartphone className="size-4" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-foreground">
                        Mobile App (Android)
                      </p>
                      <p className="text-[10px] text-muted-foreground">
                        v1.1 • Direct APK installer
                      </p>
                    </div>
                  </div>
                  <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-bold text-emerald-500">
                    APK ↓
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  render={
                    <a
                      href="/downloads/desktop/AI-Botflow-CRM-Setup.exe?v=1.1"
                      download="AI-Botflow-CRM-Setup-v1.1.exe"
                      onClick={onClose}
                      className="flex items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-popover-foreground focus:bg-accent focus:text-accent-foreground cursor-pointer"
                    />
                  }
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-blue-500/15 text-blue-500">
                      <Monitor className="size-4" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-foreground">
                        Windows App
                      </p>
                      <p className="text-[10px] text-muted-foreground">
                        v1.1 • Windows 10 / 11 (.exe)
                      </p>
                    </div>
                  </div>
                  <span className="rounded-md bg-blue-500/15 px-1.5 py-0.5 text-[9px] font-bold text-blue-500">
                    EXE ↓
                  </span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  render={
                    <a
                      href="/downloads/desktop/AI-Botflow-CRM-Mac.dmg?v=1.1"
                      download="AI-Botflow-CRM-Mac-v1.1.dmg"
                      onClick={onClose}
                      className="flex items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-popover-foreground focus:bg-accent focus:text-accent-foreground cursor-pointer"
                    />
                  }
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-purple-500/15 text-purple-500">
                      <Laptop className="size-4" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-foreground">
                        Mac App
                      </p>
                      <p className="text-[10px] text-muted-foreground">
                        v1.1 • Apple Silicon / Intel (.dmg)
                      </p>
                    </div>
                  </div>
                  <span className="rounded-md bg-purple-500/15 px-1.5 py-0.5 text-[9px] font-bold text-purple-500">
                    DMG ↓
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            {/* User Profile Dropdown Card */}
            <DropdownMenu>
              {collapsed ? (
                <DropdownMenuTrigger
                  title={profile?.full_name ?? t("defaultUser")}
                  aria-label={profile?.full_name ?? t("defaultUser")}
                  className="flex h-10 w-10 items-center justify-center rounded-xl border border-border/40 bg-card/60 transition-colors hover:bg-muted/70 focus:outline-none data-popup-open:bg-muted/70"
                >
                  <Avatar className="size-8 shrink-0 ring-1 ring-border/50">
                    {profile?.avatar_url ? (
                      <AvatarImage
                        src={profile.avatar_url}
                        alt={profile.full_name ?? t("defaultAvatar")}
                      />
                    ) : null}
                    <AvatarFallback className="bg-primary/15 text-xs font-bold text-primary">
                      {profile?.full_name?.charAt(0)?.toUpperCase() ??
                        profile?.email?.charAt(0)?.toUpperCase() ??
                        "U"}
                    </AvatarFallback>
                  </Avatar>
                </DropdownMenuTrigger>
              ) : (
                <DropdownMenuTrigger className="flex w-full items-center gap-2.5 rounded-xl border border-border/40 bg-card/60 p-1.5 text-left transition-colors hover:bg-muted/70 focus:outline-none data-popup-open:bg-muted/70">
                  <Avatar className="size-8 shrink-0 ring-1 ring-border/50">
                    {profile?.avatar_url ? (
                      <AvatarImage
                        src={profile.avatar_url}
                        alt={profile.full_name ?? t("defaultAvatar")}
                      />
                    ) : null}
                    <AvatarFallback className="bg-primary/15 text-xs font-bold text-primary">
                      {profile?.full_name?.charAt(0)?.toUpperCase() ??
                        profile?.email?.charAt(0)?.toUpperCase() ??
                        "U"}
                    </AvatarFallback>
                  </Avatar>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-semibold text-foreground">
                      {profile?.full_name ?? t("defaultUser")}
                    </p>
                    <p className="truncate text-[10px] text-muted-foreground">
                      {profile?.email ?? ""}
                    </p>
                  </div>
                  <ChevronRight className="size-3.5 text-muted-foreground/50 shrink-0" />
                </DropdownMenuTrigger>
              )}
              <DropdownMenuContent
                align="end"
                side={collapsed ? "right" : "top"}
                sideOffset={collapsed ? 10 : 8}
                className="min-w-56 bg-popover text-popover-foreground ring-border shadow-xl rounded-xl"
              >
                <DropdownMenuItem
                  render={
                    <Link
                      href="/profile"
                      onClick={onClose}
                      className="text-popover-foreground focus:bg-accent focus:text-accent-foreground cursor-pointer"
                    />
                  }
                >
                  <UserCircle className="size-4 text-primary" />
                  {t("menuProfile")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  render={
                    <Link
                      href="/settings?tab=whatsapp"
                      onClick={onClose}
                      className="text-popover-foreground focus:bg-accent focus:text-accent-foreground cursor-pointer"
                    />
                  }
                >
                  <Settings className="size-4" />
                  {t("menuSettings")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  render={
                    <a
                      href="/downloads/ai-botflow-crm.apk?v=1.1"
                      download="AI-Botflow-CRM-v1.1.apk"
                      onClick={onClose}
                      className="text-popover-foreground focus:bg-accent focus:text-accent-foreground cursor-pointer"
                    />
                  }
                >
                  <Smartphone className="size-4 text-emerald-400" />
                  <span>Download Android App</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator className="bg-border/60" />
                <DropdownMenuItem
                  onClick={signOut}
                  className="text-destructive focus:bg-destructive/10 focus:text-destructive cursor-pointer"
                >
                  <LogOut className="size-4" />
                  {t("menuSignOut")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </TooltipProvider>
      </aside>
    </>
  );
}
