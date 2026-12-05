import { describe, it, expect } from 'vitest';
import {
  isPrioritySendActive,
  withPrioritySend,
  yieldForPrioritySends,
} from './priority-lane';

describe('WhatsApp OTP priority lane', () => {
  it('resolves immediately when no priority send is active', async () => {
    expect(isPrioritySendActive()).toBe(false);
    const start = Date.now();
    await yieldForPrioritySends(1000);
    expect(Date.now() - start).toBeLessThan(50);
  });

  it('pauses broadcast workers while a priority OTP send is active and resumes immediately once done', async () => {
    let releaseOtp!: () => void;
    const otpGate = new Promise<void>((r) => {
      releaseOtp = r;
    });

    const otpPromise = withPrioritySend(async () => {
      expect(isPrioritySendActive()).toBe(true);
      await otpGate;
      return 'sent';
    });

    let broadcastResumed = false;
    const broadcastWait = yieldForPrioritySends(2000).then(() => {
      broadcastResumed = true;
    });

    await new Promise((r) => setTimeout(r, 25));
    expect(broadcastResumed).toBe(false);

    releaseOtp();
    expect(await otpPromise).toBe('sent');
    await broadcastWait;
    expect(broadcastResumed).toBe(true);
    expect(isPrioritySendActive()).toBe(false);
  });

  it('caps wait time so a stalled send can never hang broadcasts', async () => {
    let releaseStuck!: () => void;
    const stuckGate = new Promise<void>((r) => {
      releaseStuck = r;
    });

    const stuckPromise = withPrioritySend(() => stuckGate);
    const start = Date.now();
    await yieldForPrioritySends(40);
    expect(Date.now() - start).toBeGreaterThanOrEqual(30);

    releaseStuck();
    await stuckPromise;
    expect(isPrioritySendActive()).toBe(false);
  });
});
