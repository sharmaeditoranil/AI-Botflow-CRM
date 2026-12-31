import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));

import type { Contact } from '@/types';
import { resolveVariables } from './use-broadcast-sending';

const contact = (name: string | undefined) =>
  ({ id: 'c1', name, phone: '+919876543210' }) as Contact;

describe('resolveVariables — customer name', () => {
  const vars = {
    '1': { type: 'field' as const, value: 'name', fallback: 'Friend' },
    '2': { type: 'field' as const, value: 'first_name', fallback: '' },
  };

  it('replaces the old automatic "Customer" fallback', () => {
    const old = { '1': { type: 'field' as const, value: 'name', fallback: 'Customer' } };
    expect(resolveVariables(old, contact(''))).toEqual(["Sir/Ma'am"]);
  });

  it('uses the real name', () => {
    expect(resolveVariables(vars, contact('Rahul Sharma'))).toEqual(['Rahul Sharma', 'Rahul']);
  });

  it.each(['+919876543210', 'Webhook Lead', '', undefined])(
    'uses the fallback, never a blank, when the saved name is %s',
    (name) => {
      expect(resolveVariables(vars, contact(name))).toEqual(['Friend', "Sir/Ma'am"]);
    }
  );
});
