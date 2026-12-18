import { describe, expect, it } from 'vitest'
import { NATIVE_APP_BOOT_SCRIPT, isAndroidAppUserAgent } from './native-app'

const APP_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36 AIBotflowCRM/1.1.1 (Android)'

describe('isAndroidAppUserAgent', () => {
  it('matches the Android app WebView only', () => {
    expect(isAndroidAppUserAgent(APP_UA)).toBe(true)
    expect(isAndroidAppUserAgent(APP_UA.replace('1.1.1', '2.10.0'))).toBe(true)
    // Chrome on Android, desktop app, missing header
    expect(isAndroidAppUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/130.0.0.0 Mobile Safari/537.36')).toBe(false)
    expect(isAndroidAppUserAgent('Mozilla/5.0 (Macintosh) Chrome/130 Safari/537.36')).toBe(false)
    expect(isAndroidAppUserAgent(null)).toBe(false)
  })
})

describe('NATIVE_APP_BOOT_SCRIPT', () => {
  const run = (ua: string) => {
    const classes: string[] = []
    new Function('navigator', 'document', NATIVE_APP_BOOT_SCRIPT)(
      { userAgent: ua },
      { documentElement: { classList: { add: (c: string) => classes.push(c) } } },
    )
    return classes
  }
  it('tags <html> in the app and nowhere else', () => {
    expect(run(APP_UA)).toEqual(['android-app'])
    expect(run('Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile Safari/537.36')).toEqual([])
  })
})
