import { describe, expect, it } from 'vitest'
import { createWorkQueue } from './status-queue'

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('createWorkQueue', () => {
  it('never runs more than `concurrency` jobs at once and finishes them all', async () => {
    const q = createWorkQueue(3)
    let active = 0
    let peak = 0
    let done = 0
    for (let i = 0; i < 20; i++) {
      q.push(async () => {
        active++
        peak = Math.max(peak, active)
        await tick(2)
        active--
        done++
      })
    }
    await q.idle()
    expect(done).toBe(20)
    expect(peak).toBe(3)
    expect(q.size()).toBe(0)
  })

  it('keeps going after a job fails', async () => {
    const errors: unknown[] = []
    const q = createWorkQueue(1, (e) => errors.push(e))
    let ran = false
    q.push(async () => {
      throw new Error('boom')
    })
    q.push(async () => {
      ran = true
    })
    await q.idle()
    expect(ran).toBe(true)
    expect(errors).toHaveLength(1)
  })
})
