/**
 * Native Mobile & Desktop Notification / App-Badge Bridge
 *
 * Calls the native Android bridge (injected via addJavascriptInterface)
 * and Electron Desktop preload bridge (`window.aibotflowDesktop`) to:
 *   - show native push notifications
 *   - play notification sounds
 *   - update the unread message count badge directly on the app icon / logo
 */

interface AndroidBridge {
  showNotification: (title: string, body: string) => void;
  playNotificationSound: () => void;
  isAndroid: () => boolean;
  setUnreadCount?: (count: number) => void;
}

interface DesktopBridge {
  platform: string;
  setUnreadCount?: (count: number, badgePngDataUrl?: string | null) => void;
}

declare global {
  interface Window {
    AndroidBridge?: AndroidBridge;
    aibotflowDesktop?: DesktopBridge;
  }
}

/** Returns true when running inside the AI Botflow Android WebView */
export function isAndroidApp(): boolean {
  if (typeof window === "undefined") return false;
  return typeof window.AndroidBridge?.isAndroid === "function";
}

/** Returns true when running inside the AI Botflow Electron Desktop app */
export function isDesktopApp(): boolean {
  if (typeof window === "undefined") return false;
  return typeof window.aibotflowDesktop === "object" && window.aibotflowDesktop !== null;
}

/**
 * Sync the unread message badge count to the native Android launcher icon
 * and/or Electron Desktop Dock/Taskbar icon. Passing 0 clears the badge.
 */
export function syncNativeAppBadge(
  count: number,
  badgePngDataUrl?: string | null,
): void {
  if (typeof window === "undefined") return;
  const safeCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;

  try {
    if (typeof window.AndroidBridge?.setUnreadCount === "function") {
      window.AndroidBridge.setUnreadCount(safeCount);
    }
  } catch {
    // Ignore — Android bridge may be an older APK without setUnreadCount
  }

  try {
    if (typeof window.aibotflowDesktop?.setUnreadCount === "function") {
      window.aibotflowDesktop.setUnreadCount(
        safeCount,
        safeCount > 0 ? (badgePngDataUrl ?? null) : null,
      );
    }
  } catch {
    // Ignore — Desktop preload may be an older shell version
  }
}

/**
 * Play the device's default notification sound via the Android bridge.
 * No-op on web.
 */
export function playMobileNotificationSound(): void {
  try {
    if (typeof window !== "undefined" && window.AndroidBridge?.playNotificationSound) {
      window.AndroidBridge.playNotificationSound();
    }
  } catch {
    // Ignore — bridge may not be available yet
  }
}

/**
 * Show a native Android push notification and play the notification sound.
 * Falls back to the Web Notification API on non-Android browsers if allowed.
 */
export function triggerMobileNotification(opts: {
  title: string;
  body: string;
}): void {
  if (typeof window === "undefined") return;

  const { title, body } = opts;

  // Android native path
  if (window.AndroidBridge?.showNotification) {
    try {
      window.AndroidBridge.showNotification(title, body);
      return;
    } catch {
      // Fall through to web notification
    }
  }

  // Web Notification API fallback (desktop browser)
  if ("Notification" in window && Notification.permission === "granted") {
    try {
      new Notification(title, { body, icon: "/brand/app-icon-192.png" });
    } catch {
      // Ignore
    }
  }
}
