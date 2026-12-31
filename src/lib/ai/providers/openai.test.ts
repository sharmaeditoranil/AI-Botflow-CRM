import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateOpenAi } from './openai'

const args = {
  apiKey: 'k',
  model: 'gpt-5.4-mini',
  systemPrompt: 's',
  messages: [{ role: 'user' as const, content: 'hi' }],
  timeoutMs: 1000,
}
const reply = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 })

afterEach(() => vi.unstubAllGlobals())

describe('generateOpenAi', () => {
  it('retries once with a larger budget when the reply is empty', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(reply('')).mockResolvedValueOnce(reply('hello'))
    vi.stubGlobal('fetch', fetchMock)
    expect((await generateOpenAi(args)).text).toBe('hello')
    const budgets = fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).max_completion_tokens)
    expect(budgets[1]).toBeGreaterThan(budgets[0])
  })

  it('gives up after the second empty reply', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => reply(''))
    vi.stubGlobal('fetch', fetchMock)
    await expect(generateOpenAi(args)).rejects.toThrow('empty response')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not call twice when the first reply has text', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply('ok'))
    vi.stubGlobal('fetch', fetchMock)
    await generateOpenAi(args)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
