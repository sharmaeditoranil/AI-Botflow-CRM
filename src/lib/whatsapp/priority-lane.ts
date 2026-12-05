// ============================================================
// Priority lane for time-sensitive sends (WhatsApp OTPs via
// `/api/v1/messages` and live agent replies via `/api/whatsapp/send`).
//
// Bulk broadcast loops call `yieldForPrioritySends()` before sending
// the next message. When no priority send is active (99.9% of the
// time), it returns immediately with zero allocation. The instant an
// OTP arrives during a 5,000+ recipient broadcast, broadcast workers
// pause briefly until the OTP completes (capped at `maxWaitMs`) so
// single-vCPU servers and Meta API throughput never starve OTPs.
// ============================================================

let activePrioritySends = 0;
const waiters = new Set<() => void>();

function notifyWaiters(): void {
  if (activePrioritySends > 0 || waiters.size === 0) return;
  const pending = [...waiters];
  waiters.clear();
  for (const wake of pending) {
    wake();
  }
}

export function isPrioritySendActive(): boolean {
  return activePrioritySends > 0;
}

/**
 * Run `fn` inside the priority lane. Broadcast workers automatically
 * pause until all active priority sends finish.
 */
export async function withPrioritySend<T>(fn: () => Promise<T>): Promise<T> {
  activePrioritySends++;
  try {
    return await fn();
  } finally {
    activePrioritySends = Math.max(0, activePrioritySends - 1);
    if (activePrioritySends === 0) {
      notifyWaiters();
    }
  }
}

/**
 * Called by bulk broadcast workers before dispatching the next message.
 * Resolves immediately if no priority send is active; otherwise waits
 * until active priority sends finish or `maxWaitMs` elapses.
 */
export function yieldForPrioritySends(maxWaitMs = 2500): Promise<void> {
  if (activePrioritySends <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, maxWaitMs);
    waiters.add(done);
  });
}
