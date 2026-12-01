"use client";

import { useEffect, useRef } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useTotalUnread } from "@/hooks/use-total-unread";
import { syncNativeAppBadge } from "@/lib/mobile-notify";

const DEFAULT_FAVICON_URL = "/brand/app-icon-64.png";
const TITLE_PREFIX_RE = /^\(\d+\+?\)\s+/;

type NavigatorWithBadge = Navigator & {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

const overlayBadgeCache = new Map<string, string>();
const faviconBadgeCache = new Map<string, string>();

function formatBadgeText(count: number): string {
  if (count <= 0) return "";
  return count > 99 ? "99+" : String(count);
}

/**
 * Generates a crisp 32x32 transparent PNG containing ONLY the circular/pill
 * red notification badge with white text, used by Windows Electron
 * `mainWindow.setOverlayIcon(...)` directly over the taskbar app logo.
 */
function buildOverlayBadgePng(count: number): string | null {
  if (typeof document === "undefined" || count <= 0) return null;
  const label = formatBadgeText(count);
  const cached = overlayBadgeCache.get(label);
  if (cached) return cached;

  try {
    const size = 32;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.clearRect(0, 0, size, size);

    // Vibrant red pill/circle with white ring so it pops against the green logo
    ctx.fillStyle = "#EF4444";
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2 - 1.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.lineWidth = 2;
    ctx.strokeStyle = "#FFFFFF";
    ctx.stroke();

    const fontSize = label.length >= 3 ? 13 : label.length === 2 ? 16 : 19;
    ctx.fillStyle = "#FFFFFF";
    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, size / 2, size / 2 + 1);

    const dataUrl = canvas.toDataURL("image/png");
    overlayBadgeCache.set(label, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

/**
 * Draws the app logo (64x64) with a vibrant red unread count badge in the
 * top-right corner for the browser tab favicon.
 */
function buildFaviconWithBadge(
  baseImage: HTMLImageElement,
  count: number,
): string | null {
  if (typeof document === "undefined" || count <= 0) return null;
  const label = formatBadgeText(count);
  const cached = faviconBadgeCache.get(label);
  if (cached) return cached;

  try {
    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(baseImage, 0, 0, size, size);

    // Draw high-contrast badge in top-right quadrant
    const badgeHeight = 32;
    const badgeWidth = label.length >= 3 ? 44 : label.length === 2 ? 36 : 32;
    const x = size - badgeWidth;
    const y = 0;
    const r = badgeHeight / 2;

    ctx.fillStyle = "#EF4444";
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + badgeWidth - r, y);
    ctx.quadraticCurveTo(x + badgeWidth, y, x + badgeWidth, y + r);
    ctx.quadraticCurveTo(
      x + badgeWidth,
      y + badgeHeight,
      x + badgeWidth - r,
      y + badgeHeight,
    );
    ctx.lineTo(x + r, y + badgeHeight);
    ctx.quadraticCurveTo(x, y + badgeHeight, x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
    ctx.fill();

    ctx.lineWidth = 3;
    ctx.strokeStyle = "#FFFFFF";
    ctx.stroke();

    const fontSize = label.length >= 3 ? 19 : label.length === 2 ? 22 : 24;
    ctx.fillStyle = "#FFFFFF";
    ctx.font = `800 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, x + badgeWidth / 2, y + badgeHeight / 2 + 1);

    const dataUrl = canvas.toDataURL("image/png");
    faviconBadgeCache.set(label, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

function setDocumentFavicon(href: string) {
  if (typeof document === "undefined") return;
  let link = document.querySelector<HTMLLinkElement>(
    'link[rel="icon"][data-aibotflow-badge="true"]',
  );
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/png";
    link.setAttribute("data-aibotflow-badge", "true");
    document.head.appendChild(link);
  }
  link.href = href;
}

function removeBadgeFavicon() {
  if (typeof document === "undefined") return;
  const link = document.querySelector<HTMLLinkElement>(
    'link[rel="icon"][data-aibotflow-badge="true"]',
  );
  if (link) link.remove();
}

function syncPwaAppBadge(count: number) {
  if (typeof navigator === "undefined") return;
  const nav = navigator as NavigatorWithBadge;

  try {
    if (count > 0) {
      if (typeof nav.setAppBadge === "function") {
        void nav.setAppBadge(count).catch(() => {});
      }
    } else {
      if (typeof nav.clearAppBadge === "function") {
        void nav.clearAppBadge().catch(() => {});
      } else if (typeof nav.setAppBadge === "function") {
        void nav.setAppBadge(0).catch(() => {});
      }
    }
  } catch {
    // Unsupported browser
  }

  // Also inform Service Worker (helps installed PWAs keep badge in sync)
  try {
    if ("serviceWorker" in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({
        type: "SET_APP_BADGE",
        count,
      });
    }
  } catch {
    // ignore
  }
}

/**
 * Headless component mounted once inside the authenticated DashboardShell.
 * Synchronizes the live unread inbox message count across:
 *   1. Native Android app launcher logo (`AndroidBridge.setUnreadCount`)
 *   2. Native Electron Desktop Dock (macOS) & Taskbar Overlay Icon (Windows)
 *   3. Installed PWA app icon (`navigator.setAppBadge` + Service Worker)
 *   4. Browser tab title (`(5) Aibotflow`) & dynamic badged tab favicon
 *
 * Automatically clears every badge to 0 when all messages are read OR when
 * the user signs out (component unmounts).
 */
export function UnreadBadgeSync() {
  const { user } = useAuth();
  const totalUnread = useTotalUnread();
  const countRef = useRef(0);
  const logoImgRef = useRef<HTMLImageElement | null>(null);
  const applyingTitleRef = useRef(false);

  const effectiveCount = user ? totalUnread : 0;
  countRef.current = effectiveCount;

  // Apply document title prefix + observe Next.js client route title changes
  useEffect(() => {
    if (typeof document === "undefined") return;

    const applyTitle = () => {
      if (applyingTitleRef.current) return;
      applyingTitleRef.current = true;
      try {
        const cleanTitle = document.title.replace(TITLE_PREFIX_RE, "");
        const count = countRef.current;
        const desired = count > 0 ? `(${count}) ${cleanTitle}` : cleanTitle;
        if (document.title !== desired) {
          document.title = desired;
        }
      } finally {
        applyingTitleRef.current = false;
      }
    };

    applyTitle();

    const titleEl = document.querySelector("title");
    if (!titleEl) return;
    const observer = new MutationObserver(() => {
      applyTitle();
    });
    observer.observe(titleEl, { childList: true, characterData: true, subtree: true });

    return () => {
      observer.disconnect();
    };
  }, [effectiveCount]);

  // Sync PWA, Desktop (Mac/Windows), Android, and dynamic Favicon whenever count changes
  useEffect(() => {
    const count = effectiveCount;

    // 1. PWA App Icon Badge
    syncPwaAppBadge(count);

    // 2. Native Android & Electron Desktop (Mac Dock + Windows Taskbar Overlay)
    const overlayPng = count > 0 ? buildOverlayBadgePng(count) : null;
    syncNativeAppBadge(count, overlayPng);

    // 3. Browser Tab Favicon Badge
    if (count <= 0) {
      removeBadgeFavicon();
      return;
    }

    const applyFavicon = (img: HTMLImageElement) => {
      const badgedHref = buildFaviconWithBadge(img, count);
      if (badgedHref) setDocumentFavicon(badgedHref);
    };

    if (logoImgRef.current && logoImgRef.current.complete && logoImgRef.current.naturalWidth > 0) {
      applyFavicon(logoImgRef.current);
    } else {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        logoImgRef.current = img;
        if (countRef.current > 0) {
          const badgedHref = buildFaviconWithBadge(img, countRef.current);
          if (badgedHref) setDocumentFavicon(badgedHref);
        }
      };
      img.src = DEFAULT_FAVICON_URL;
    }
  }, [effectiveCount]);

  // Clear all badges immediately on unmount (e.g. when user logs out)
  useEffect(() => {
    return () => {
      if (typeof document !== "undefined") {
        document.title = document.title.replace(TITLE_PREFIX_RE, "");
      }
      removeBadgeFavicon();
      syncPwaAppBadge(0);
      syncNativeAppBadge(0, null);
    };
  }, []);

  return null;
}
