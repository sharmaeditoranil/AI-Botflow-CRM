// Read-only QA crawl of dash.aibotflow.in.
//
// Signs in with a hidden Chrome, opens every dashboard page (and every
// settings section, tab and a sample detail page) at desktop AND phone size,
// clicks the tabs on each page, and records:
//   - JavaScript errors and console errors
//   - failed API / database requests (status >= 400 or network failure)
//   - pages that scroll sideways (layout overflow) on phone
//   - buttons with no text/label, broken images, "something went wrong" text
//   - a screenshot of every page
// Every write request (POST/PATCH/PUT/DELETE) except the sign-in is BLOCKED,
// so nothing in the database can change.
//
// Run (the login is read from the environment, never stored in this file):
//   APP_EMAIL='you@example.com' APP_PASS='your-password' node qa/qa-crawl.mjs
// Output: qa/out/<time>/report.json, report.txt and screenshots.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EMAIL = process.env.APP_EMAIL
const PASS = process.env.APP_PASS
const BASE = process.env.BASE || 'https://dash.aibotflow.in'
if (!EMAIL || !PASS) {
  console.error("Set APP_EMAIL and APP_PASS first, e.g.  APP_EMAIL='…' APP_PASS='…' node qa/qa-crawl.mjs")
  process.exit(1)
}
const STAMP = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')
const OUT = path.join(HERE, 'out', STAMP)
fs.mkdirSync(OUT, { recursive: true })
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'aibotflow-qa-'))
const PORT = 9378

const chrome = spawn(
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run', 'about:blank'],
  { stdio: 'ignore' },
)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const finish = (code) => {
  try { chrome.kill() } catch {}
  try { fs.rmSync(PROFILE, { recursive: true, force: true }) } catch {}
  process.exit(code)
}

let target
for (let i = 0; i < 40 && !target; i++) {
  await sleep(300)
  try { target = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === 'page') } catch {}
}
if (!target) { console.error('Could not start Chrome.'); finish(1) }

const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r) => (ws.onopen = r))
let id = 0
const pending = new Map()
const handlers = []
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else handlers.forEach((h) => h(m))
}
const send = (method, params = {}) =>
  new Promise((res) => { const i = ++id; pending.set(i, (m) => res(m.result ?? m)); ws.send(JSON.stringify({ id: i, method, params })) })
const evaluate = async (expression) =>
  (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value

// ---------- what we collect for the current page ----------
let cur = null
const newBucket = (page, size) => ({ page, size, jsErrors: [], consoleErrors: [], failedRequests: [], blockedWrites: [], checks: {} })
const short = (u) => String(u).split('?')[0].replace(/^https?:\/\/[^/]+/, '').slice(0, 140)
const reqUrl = new Map()

handlers.push((m) => {
  if (!cur) return
  const p = m.params
  if (m.method === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails
    cur.jsErrors.push(String(d.exception?.description || d.text).split('\n').slice(0, 3).join(' | ').slice(0, 400))
  } else if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
    cur.consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 400))
  } else if (m.method === 'Log.entryAdded' && p.entry.level === 'error' && p.entry.source !== 'network') {
    cur.consoleErrors.push(String(p.entry.text).slice(0, 400))
  } else if (m.method === 'Network.requestWillBeSent') {
    reqUrl.set(p.requestId, `${p.request.method} ${p.request.url}`)
  } else if (m.method === 'Network.responseReceived') {
    const s = p.response.status
    if (s >= 400 && !/favicon|\/_next\/static\/.*\.map$/.test(p.response.url)) {
      cur.failedRequests.push(`${s} ${short(p.response.url)}`)
      if (s >= 500) {
        const bucket = cur
        const full = decodeURIComponent(p.response.url).replace(/^https?:\/\/[^/]+/, '').slice(0, 400)
        // Save the error body (e.g. a Postgres timeout message) for server errors.
        setTimeout(async () => {
          const b = await send('Network.getResponseBody', { requestId: p.requestId })
          ;(bucket.serverErrors ??= []).push(`${s} ${full} -> ${String(b?.body ?? '').slice(0, 300)}`)
        }, 300)
      }
    }
  } else if (m.method === 'Network.loadingFailed' && !p.canceled && p.blockedReason !== 'inspector' && p.errorText !== 'net::ERR_BLOCKED_BY_CLIENT') {
    const u = reqUrl.get(p.requestId) || ''
    if (!/realtime|websocket/i.test(u)) cur.failedRequests.push(`${p.errorText} ${short(u.split(' ')[1] || u)}`)
  }
})

// ---------- block every write (except signing in) ----------
let allowAuth = true
await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
handlers.push((m) => {
  if (m.method !== 'Fetch.requestPaused') return
  const { request, requestId } = m.params
  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
  const isAuth = /\/auth\/v1\/token/.test(request.url)
  if (isWrite && !(allowAuth && isAuth)) {
    // Harmless analytics/realtime pings are allowed; data writes are not.
    if (/\/realtime\/|google-analytics|googletagmanager|\/_next\//.test(request.url)) return void send('Fetch.continueRequest', { requestId })
    cur?.blockedWrites.push(`${request.method} ${short(request.url)}`)
    return void send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
  }
  send('Fetch.continueRequest', { requestId })
})

await send('Page.enable')
await send('Runtime.enable')
await send('Log.enable')
await send('Network.enable')

const SIZES = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  phone: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
}
const setSize = async (size) => {
  await send('Emulation.setDeviceMetricsOverride', SIZES[size])
  await send('Emulation.setTouchEmulationEnabled', { enabled: SIZES[size].mobile })
}

// ---------- sign in ----------
await setSize('desktop')
await send('Page.navigate', { url: BASE + '/login' })
await sleep(5000)
const submitted = await evaluate(`(() => {
  const set = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })) }
  const e = document.querySelector('input[type=email]'), p = document.querySelector('input[type=password]')
  if (!e || !p) return 'no-form'
  set(e, ${JSON.stringify(EMAIL)}); set(p, ${JSON.stringify(PASS)})
  const b = [...document.querySelectorAll('button')].find((x) => /sign in|log in|login/i.test(x.textContent) && !/google/i.test(x.textContent))
  if (!b) return 'no-button'
  b.click(); return 'submitted'
})()`)
let signedIn = false
for (let i = 0; i < 80 && !signedIn; i++) {
  await sleep(250)
  signedIn = !String(await evaluate('location.pathname')).startsWith('/login')
}
allowAuth = false
if (!signedIn) { console.error('Login failed (' + submitted + ') — check the email and password.'); ws.close(); finish(2) }
console.log('Signed in. Crawling… (writes are blocked)')

// ---------- page checks run inside the page ----------
const PAGE_CHECKS = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' }
  const label = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || el.querySelector('img[alt]')?.alt || el.querySelector('svg title')?.textContent || '').trim()
  const btns = [...document.querySelectorAll('button, [role=button], a[href]')].filter(vis)
  const unlabeled = btns.filter((b) => !label(b)).map((b) => (b.outerHTML || '').slice(0, 160))
  const brokenImgs = [...document.images].filter((i) => vis(i) && i.complete && i.naturalWidth === 0 && i.src && !i.src.startsWith('data:')).map((i) => i.src.split('?')[0].slice(-80))
  const sideways = document.documentElement.scrollWidth - window.innerWidth
  const offscreen = [...document.querySelectorAll('button, input, select, textarea, a[href]')].filter(vis).filter((el) => { const r = el.getBoundingClientRect(); return r.right > window.innerWidth + 2 || r.left < -2 }).map((el) => label(el).slice(0, 40) || el.tagName).slice(0, 10)
  const text = document.body.innerText || ''
  const errorText = [
    ...(text.match(/(something went wrong|application error|unexpected error|failed to load|could not load|error loading|internal server error)/gi) || []),
    // Case-sensitive, whole-word: "NaN" / "undefined" / "[object Object]" leaking into the UI
    ...(text.match(/\\bNaN\\b|\\bundefined\\b|\\[object Object\\]|\\b[A-Z][A-Za-z]+\\.[a-z][A-Za-z]+\\.[a-z][A-Za-z-]+\\b/g) || []),
  ].slice(0, 5)
  const spinners = [...document.querySelectorAll('.animate-spin, [aria-busy=true]')].filter(vis).length
  const tinyText = [...document.querySelectorAll('p, span, td, label, button, a')].filter(vis).filter((el) => el.childElementCount === 0 && el.textContent.trim() && parseFloat(getComputedStyle(el).fontSize) < 11).length
  const tooSmallTargets = window.innerWidth < 500 ? btns.filter((b) => { const r = b.getBoundingClientRect(); return r.width < 28 || r.height < 28 }).length : 0
  return { title: document.title, path: location.pathname + location.search, buttons: btns.length, unlabeled: unlabeled.slice(0, 8), unlabeledCount: unlabeled.length, brokenImgs, sidewaysScrollPx: sideways > 1 ? sideways : 0, offscreen, errorText, spinnersStillShowing: spinners, tinyTextCount: tinyText, tooSmallTapTargets: tooSmallTargets, emptyPage: text.trim().length < 40 }
})()`

const results = []
const slug = (p) => p.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '_') || 'root'

async function visit(page, size, { tabs = true } = {}) {
  cur = newBucket(page, size)
  await send('Page.navigate', { url: BASE + page })
  // wait for the network to settle a bit
  await sleep(6500)
  await evaluate(`(() => { const s = document.createElement('style'); s.textContent = 'nextjs-portal{display:none!important}'; document.head.appendChild(s) })()`)
  cur.checks = await evaluate(PAGE_CHECKS)
  const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 70, captureBeyondViewport: false })
  if (r?.data) fs.writeFileSync(path.join(OUT, `${size}-${slug(page)}.jpg`), Buffer.from(r.data, 'base64'))

  // Click each tab on the page (tabs only switch views; writes are blocked anyway).
  if (tabs) {
    const tabCount = await evaluate(`[...document.querySelectorAll('[role=tab]')].filter((t) => t.offsetParent).length`)
    cur.tabsClicked = []
    for (let i = 0; i < Math.min(tabCount || 0, 12); i++) {
      const name = await evaluate(`(() => { const t = [...document.querySelectorAll('[role=tab]')].filter((t) => t.offsetParent)[${i}]; if (!t) return null; t.click(); return (t.textContent || '').trim().slice(0, 30) })()`)
      if (!name) continue
      await sleep(1800)
      const c = await evaluate(PAGE_CHECKS)
      cur.tabsClicked.push({ tab: name, errorText: c.errorText, sidewaysScrollPx: c.sidewaysScrollPx, spinners: c.spinnersStillShowing })
      const s = await send('Page.captureScreenshot', { format: 'jpeg', quality: 60 })
      if (s?.data) fs.writeFileSync(path.join(OUT, `${size}-${slug(page)}-tab${i + 1}.jpg`), Buffer.from(s.data, 'base64'))
    }
  }
  const done = cur
  cur = null
  results.push(done)
  const bad = done.jsErrors.length + done.failedRequests.length + (done.checks?.sidewaysScrollPx ? 1 : 0) + (done.checks?.errorText?.length || 0)
  console.log(`${bad ? '✗' : '✓'} ${size.padEnd(7)} ${page}${bad ? `  (${done.jsErrors.length} js, ${done.failedRequests.length} req, overflow ${done.checks?.sidewaysScrollPx || 0}px)` : ''}`)
  return done
}

const PAGES = [
  '/dashboard', '/inbox', '/contacts', '/pipelines', '/broadcasts', '/broadcasts/new', '/automations', '/automations/new',
  '/flows', '/agents', '/gmb', '/notifications', '/billing', '/profile',
  ...['overview', 'profile', 'security', 'appearance', 'whatsapp', 'wa-profile', 'social', 'templates', 'quick-replies', 'fields', 'deals', 'members', 'billing', 'api'].map((s) => `/settings?tab=${s}`),
  '/super-admin', '/super-admin/tenants', '/super-admin/plans', '/super-admin/coupons', '/super-admin/settings', '/super-admin/storage',
]

for (const size of ['desktop', 'phone']) {
  await setSize(size)
  for (const p of PAGES) await visit(p, size)

  // Sample detail pages, found from the list pages' links.
  for (const [list, re] of [['/automations', /^\/automations\/[^/]+\/edit$/], ['/automations', /^\/automations\/[^/]+\/logs$/], ['/broadcasts', /^\/broadcasts\/[0-9a-f-]{36}$/], ['/flows', /^\/flows\/[0-9a-f-]{36}$/]]) {
    await send('Page.navigate', { url: BASE + list })
    await sleep(5000)
    const links = await evaluate(`[...document.querySelectorAll('a[href]')].map((a) => new URL(a.href).pathname)`)
    const hit = (links || []).find((l) => re.test(l))
    if (hit) await visit(hit, size, { tabs: false })
  }
  // Open the first chat in the inbox.
  await send('Page.navigate', { url: BASE + '/inbox' })
  await sleep(6000)
  const chat = await evaluate(`(() => { const a = [...document.querySelectorAll('a[href*="/inbox?"], [data-conversation-id]')][0]; if (!a) return null; return a.getAttribute('href') || ('/inbox?c=' + a.getAttribute('data-conversation-id')) })()`)
  if (chat) await visit(chat, size, { tabs: false })
}

// ---------- report ----------
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(results, null, 1))
const lines = []
for (const r of results) {
  const c = r.checks || {}
  const issues = []
  if (r.jsErrors.length) issues.push(`JS errors: ${[...new Set(r.jsErrors)].join(' || ')}`)
  if (r.consoleErrors.length) issues.push(`console errors: ${[...new Set(r.consoleErrors)].slice(0, 5).join(' || ')}`)
  for (const e of r.serverErrors || []) issues.push(`SERVER ERROR: ${e}`)
  if (r.failedRequests.length) issues.push(`failed requests: ${[...new Set(r.failedRequests)].join(', ')}`)
  if (c.sidewaysScrollPx) issues.push(`scrolls sideways by ${c.sidewaysScrollPx}px`)
  if (c.offscreen?.length) issues.push(`controls off-screen: ${c.offscreen.join(', ')}`)
  if (c.errorText?.length) issues.push(`error text on page: ${c.errorText.join(', ')}`)
  if (c.brokenImgs?.length) issues.push(`broken images: ${c.brokenImgs.join(', ')}`)
  if (c.unlabeledCount) issues.push(`${c.unlabeledCount} buttons/links without a label`)
  if (c.spinnersStillShowing) issues.push(`${c.spinnersStillShowing} spinners still showing after 6.5s`)
  if (c.emptyPage) issues.push('page looks empty')
  if (c.tooSmallTapTargets) issues.push(`${c.tooSmallTapTargets} tap targets smaller than 28px`)
  for (const t of r.tabsClicked || []) if (t.errorText?.length || t.sidewaysScrollPx) issues.push(`tab "${t.tab}": ${[...(t.errorText || []), t.sidewaysScrollPx ? `sideways ${t.sidewaysScrollPx}px` : ''].filter(Boolean).join(', ')}`)
  if (r.blockedWrites.length) issues.push(`(blocked writes, for info: ${[...new Set(r.blockedWrites)].slice(0, 5).join(', ')})`)
  lines.push(`${issues.length ? '✗' : '✓'} [${r.size}] ${r.page}${issues.length ? '\n    - ' + issues.join('\n    - ') : ''}`)
}
fs.writeFileSync(path.join(OUT, 'report.txt'), lines.join('\n') + '\n')
console.log(`\nDone. Report: ${path.join(OUT, 'report.txt')}`)
ws.close()
finish(0)
