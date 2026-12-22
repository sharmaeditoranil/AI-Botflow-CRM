import { describe, it, expect, vi, beforeEach } from 'vitest';
import { POST } from './route';

// The route ACKs WAHA immediately ({ status: 'accepted' }) and applies the
// delivery-status change in a background queue, so the tests assert the
// HTTP reply first and then wait for the queued DB work.

const mockUpdate = vi.fn();
let mockMessageRow: any = null;

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({
    from: vi.fn((table: string) => {
      if (table === 'whatsapp_config') {
        // The session is linked to a CRM account.
        const q: any = {
          select: () => q,
          eq: () => q,
          maybeSingle: async () => ({ data: { id: 'cfg-1', account_id: 'acct-1' }, error: null }),
        };
        return q;
      }
      if (table === 'messages') {
        return {
          select: () => ({
            eq: () => ({
              order: () => ({
                limit: () => ({
                  maybeSingle: async () => ({ data: mockMessageRow, error: null }),
                }),
              }),
            }),
          }),
          update: (values: Record<string, unknown>) => {
            mockUpdate(values);
            return { eq: async () => ({ error: null }) };
          },
        };
      }
      if (table === 'broadcast_recipients') {
        return {
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
          update: () => ({ eq: async () => ({ error: null }) }),
        };
      }
      const q: any = {
        select: () => q,
        update: () => q,
        insert: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: null }),
      };
      return q;
    }),
  }),
}));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until the background queue has made `n` message updates (or time out). */
async function settle(expectUpdates: number) {
  for (let i = 0; i < 50 && mockUpdate.mock.calls.length < expectUpdates; i++) await sleep(5);
  await sleep(20);
}

// Each test uses its own session, so the route's per-session caches and
// duplicate-ack guard don't carry over between tests.
let n = 0;
function ackRequest(ack: number, ackName: string, id = '3EB023F48C6') {
  n += 1;
  return new Request('http://localhost:3000/api/waha/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event: 'message.ack',
      session: `web_session_test_${n}`,
      payload: { id, fromMe: true, ack, ackName },
    }),
  });
}

describe('WAHA Webhook Route - message.ack', () => {
  beforeEach(() => {
    mockUpdate.mockClear();
    mockMessageRow = {
      id: 'msg-uuid-1',
      conversation_id: 'conv-1',
      message_id: '3EB023F48C6',
      status: 'sent',
    };
  });

  it('updates message status to delivered on ack: 2', async () => {
    const res = await POST(ackRequest(2, 'DEVICE', 'true_919939967431@c.us_3EB023F48C6'));
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('accepted');

    await settle(1);
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: 'delivered' }));
  });

  it('updates message status to read on ack: 3 (blue tick)', async () => {
    mockMessageRow.status = 'delivered';
    const res = await POST(ackRequest(3, 'READ'));
    expect((await res.json()).status).toBe('accepted');

    await settle(1);
    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: 'read' }));
  });

  it('does not downgrade status if message is already read', async () => {
    mockMessageRow.status = 'read';
    const res = await POST(ackRequest(2, 'DEVICE'));
    expect((await res.json()).status).toBe('accepted');

    await settle(0);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
