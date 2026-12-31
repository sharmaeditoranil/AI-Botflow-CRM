import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bunnyDelete, bunnyListExpired, mediaStorage } from './bunny'

const supabase = () => {
  const upload = vi.fn().mockResolvedValue({ error: null })
  return {
    upload,
    storage: {
      from: () => ({ upload, getPublicUrl: (p: string) => ({ data: { publicUrl: `https://sb/${p}` } }) }),
    },
  }
}
const opts = { contentType: 'image/jpeg', cacheControl: '3600', upsert: true }

beforeEach(() => {
  vi.stubEnv('BUNNY_STORAGE_ZONE', 'zone')
  vi.stubEnv('BUNNY_STORAGE_PASSWORD', 'secret')
  vi.stubEnv('BUNNY_CDN_URL', 'zone.b-cdn.net/')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('mediaStorage', () => {
  it('stays on Supabase until every setting is present', () => {
    vi.stubEnv('BUNNY_CDN_URL', '')
    const { storage } = supabase()
    expect(mediaStorage(storage)).toBe(storage)
  })

  it('uploads to Bunny and returns the CDN address', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 201 }))
    vi.stubGlobal('fetch', fetchMock)
    const { storage, upload } = supabase()
    const bucket = mediaStorage(storage).from('chat-media')
    expect(await bucket.upload('account-1/inbound/a.jpg', Buffer.from('x'), opts)).toEqual({ error: null })
    expect(bucket.getPublicUrl('account-1/inbound/a.jpg').data.publicUrl).toBe(
      'https://zone.b-cdn.net/chat-media/account-1/inbound/a.jpg',
    )
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://sg.storage.bunnycdn.com/zone/chat-media/account-1/inbound/a.jpg',
    )
    expect(fetchMock.mock.calls[0][1].headers.AccessKey).toBe('secret')
    expect(fetchMock.mock.calls[0][1].headers['Override-Content-Type']).toBe('image/jpeg')
    expect(upload).not.toHaveBeenCalled()

    await bucket.upload('account-1/inbound/a.html', Buffer.from('x'), { ...opts, contentType: 'text/html' })
    expect(fetchMock.mock.calls[1][1].headers['Override-Content-Type']).toBe('application/octet-stream')
  })

  it('falls back to Supabase when Bunny fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    const { storage, upload } = supabase()
    const bucket = mediaStorage(storage).from('chat-media')
    await bucket.upload('a.jpg', Buffer.from('x'), opts)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(bucket.getPublicUrl('a.jpg').data.publicUrl).toBe('https://sb/a.jpg')
  })
})

describe('cleanup helpers', () => {
  it('lists only files older than the cutoff, in subfolders too', async () => {
    const file = (ObjectName: string, DateCreated: string) => ({ ObjectName, DateCreated, IsDirectory: false, Length: 5 })
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      Response.json(
        url.endsWith('/chat-media/')
          ? [{ ObjectName: 'account-1', IsDirectory: true, Length: 0, DateCreated: '2026-01-01T00:00:00' }]
          : [file('old.jpg', '2026-01-01T00:00:00.123'), file('new.jpg', '2026-03-01T00:00:00')],
      ),
    ))
    expect(await bunnyListExpired('chat-media', Date.parse('2026-02-01T00:00:00Z'))).toEqual([
      { path: 'chat-media/account-1/old.jpg', size: 5 },
    ])
  })

  it('never sends a folder delete', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect(await bunnyDelete('chat-media/account-1/')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
