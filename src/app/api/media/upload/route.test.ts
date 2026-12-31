import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ upload: vi.fn(), del: vi.fn(), config: vi.fn() }))
vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({ accountId: 'A1' }),
  toErrorResponse: () => Response.json({ error: 'x' }, { status: 500 }),
}))
vi.mock('@/lib/storage/bunny', () => ({
  bunnyUpload: mocks.upload,
  bunnyDelete: mocks.del,
  getBunnyConfig: mocks.config,
}))
import { DELETE, POST } from './route'

const post = (type: string, size: number, body = 'hello') =>
  POST(
    new Request(`https://x/api/media/upload?bucket=chat-media&name=a.jpg&size=${size}`, {
      method: 'POST',
      headers: { 'content-type': type },
      body,
    }),
  )
const del = (path: string) =>
  DELETE(new Request(`https://x/api/media/upload?path=${encodeURIComponent(path)}`, { method: 'DELETE' }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.config.mockReturnValue({})
  mocks.upload.mockResolvedValue('https://cdn/a.jpg')
  mocks.del.mockResolvedValue(true)
})

describe('/api/media/upload', () => {
  it("stores the file in the caller's own account folder", async () => {
    expect((await post('image/jpeg', 5)).status).toBe(200)
    expect(mocks.upload.mock.calls[0][0]).toMatch(/^chat-media\/account-A1\/\d+-a\.jpg$/)
  })
  it('rejects a body that arrived cut short', async () => {
    expect((await post('image/jpeg', 999)).status).toBe(400)
    expect(mocks.upload).not.toHaveBeenCalled()
  })
  it('rejects web pages', async () => {
    expect((await post('text/html', 5)).status).toBe(400)
  })
  it('answers 501 when Bunny is off', async () => {
    mocks.config.mockReturnValue(null)
    expect((await post('image/jpeg', 5)).status).toBe(501)
  })
  it("deletes only the caller's own files", async () => {
    expect((await del('chat-media/account-A1/1-a.jpg')).status).toBe(200)
    expect((await del('chat-media/account-B2/1-a.jpg')).status).toBe(403)
    expect((await del('chat-media/account-A1/../account-B2/a.jpg')).status).toBe(403)
    expect((await del('chat-media/account-A1/')).status).toBe(403)
    expect(mocks.del).toHaveBeenCalledTimes(1)
  })
})
