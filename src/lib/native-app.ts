// ------------------------------------------------------------
// Running inside the Android app (Play Store build).
//
// Google Play requires digital purchases made in an app to go through
// Play Billing, and forbids steering users to another way to pay. Plans
// and wallet recharges are sold via Razorpay, so inside the Android app
// every buy / upgrade / recharge control is hidden and the purchase APIs
// refuse the app's requests. Billing stays viewable (plan, usage,
// invoices); buying happens on the web.
//
// The app's WebView appends "AIBotflowCRM/<version> (Android)" to its
// user agent (MainActivity.kt). A boot script in the root layout puts
// `android-app` on <html> before first paint, and CSS hides anything
// marked `data-store-hide` (and shows `data-store-only`) — no flash and
// no hydration mismatch.
// ------------------------------------------------------------

export const ANDROID_APP_UA = /AIBotflowCRM\/[\d.]+ \(Android\)/

export function isAndroidAppUserAgent(ua: string | null | undefined): boolean {
  return ANDROID_APP_UA.test(ua ?? '')
}

/** Runs before hydration (root layout): tags <html> inside the Android app. */
export const NATIVE_APP_BOOT_SCRIPT = `try{if(${ANDROID_APP_UA}.test(navigator.userAgent))document.documentElement.classList.add('android-app')}catch(e){}`

/** Client-side check for handlers (rendering should prefer the CSS hooks). */
export function isAndroidApp(): boolean {
  return typeof navigator !== 'undefined' && isAndroidAppUserAgent(navigator.userAgent)
}

export const PURCHASE_UNAVAILABLE_MESSAGE =
  'Plan changes and wallet recharges are not available in the Android app.'
