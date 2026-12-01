// ------------------------------------------------------------
// Delivery-status webhooks, a few at a time.
//
// A 5,000-recipient broadcast makes Meta send ~15,000 status callbacks
// (sent → delivered → read) within minutes. Each one updates
// broadcast_recipients, whose trigger bumps the SAME broadcasts row, so
// processing them all at once queued hundreds of writes on one row lock:
// statements timed out, the app's CPU and memory filled up, and everything
// else — inbound messages, website OTP / automation webhooks, API sends —
// slowed down or failed while a broadcast was going out.
//
// Status updates now run through this in-process queue with a small
// concurrency, so they drain steadily and never crowd out real work.
// (Inbound messages are not queued here.) The app runs as one long-lived
// Node server, so queued work continues after the webhook has been acked.
// ------------------------------------------------------------

type Job = () => Promise<unknown>

export interface WorkQueue {
  push(job: Job): void
  /** Jobs waiting + running. */
  size(): number
  /** Resolves when everything queued so far has finished (tests). */
  idle(): Promise<void>
}

export function createWorkQueue(concurrency: number, onError?: (err: unknown) => void): WorkQueue {
  const waiting: Job[] = []
  let running = 0
  let idleWaiters: (() => void)[] = []

  const next = () => {
    while (running < concurrency && waiting.length > 0) {
      const job = waiting.shift()!
      running++
      Promise.resolve()
        .then(job)
        .catch((err) => onError?.(err))
        .finally(() => {
          running--
          if (running === 0 && waiting.length === 0) {
            const w = idleWaiters
            idleWaiters = []
            w.forEach((fn) => fn())
          }
          next()
        })
    }
  }

  return {
    push(job) {
      waiting.push(job)
      next()
    },
    size: () => waiting.length + running,
    idle: () =>
      running === 0 && waiting.length === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => idleWaiters.push(resolve)),
  }
}

/**
 * Shared queue for WhatsApp delivery-status updates.
 * Concurrency = 1 serializes broadcast_recipients updates cleanly so
 * concurrent Meta status callbacks never contend on the parent broadcasts
 * row lock or starve OTPs / Inbox queries on small DB instances.
 */
export const statusUpdateQueue = createWorkQueue(1, (err) =>
  console.error('[status-queue] status update failed:', err),
)

/**
 * Low-concurrency background queue for mirroring sent broadcast messages
 * into Inbox conversations/messages so bulk sends don't flood Postgres.
 */
export const broadcastInboxWriteQueue = createWorkQueue(2, (err) =>
  console.error('[broadcast-inbox-queue] inbox mirror failed:', err),
)
