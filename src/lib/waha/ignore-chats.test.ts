import { afterEach, expect, it, vi } from 'vitest'
import { ensureWahaSessionsIgnoreUnusedChats } from './client'

afterEach(() => vi.unstubAllGlobals())

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const all = { status: true, groups: true, channels: true, broadcast: true }
const webhooks = [{ url: 'https://x/api/waha/webhook', events: ['message.any'] }]
const noweb = { markOnline: true, store: { enabled: true, fullSync: false } }

it('updates only connected sessions that lack the list, keeping their config', async () => {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'PUT'
      ? json({})
      : json([
          { name: 'old', status: 'WORKING', config: { webhooks, noweb } },
          { name: 'done', status: 'WORKING', config: { webhooks, noweb, ignore: all } },
          { name: 'dead', status: 'FAILED', config: { webhooks, noweb } },
          { name: 'noconfig', status: 'WORKING', config: null },
        ]),
  )
  vi.stubGlobal('fetch', fetchMock)

  expect(await ensureWahaSessionsIgnoreUnusedChats()).toEqual(['old'])
  const puts = fetchMock.mock.calls.filter((c) => c[1]?.method === 'PUT')
  expect(puts).toHaveLength(1)
  expect(JSON.parse(String(puts[0][1]?.body)).config).toEqual({ webhooks, noweb, ignore: all })
})

it('does nothing when WAHA is unreachable', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')))
  expect(await ensureWahaSessionsIgnoreUnusedChats()).toEqual([])
})
