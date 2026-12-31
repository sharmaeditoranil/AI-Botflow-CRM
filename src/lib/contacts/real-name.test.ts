import { describe, expect, it } from 'vitest';

import { pickRealName, realName } from './real-name';

describe('realName', () => {
  it.each(['Rahul Sharma', 'राहुल शर्मा', ' Customer Care India ', 'Li'])(
    'keeps %s',
    (name) => expect(realName(name)).toBe(name.trim())
  );

  it.each([
    'Customer', ' customer ', 'Webhook Lead', '+919876543210', '91 98765 43210',
    '-', '.', '', null, undefined, 42,
  ])('rejects %s', (name) => expect(realName(name)).toBe(''));
});

describe('pickRealName', () => {
  it('skips placeholders and numbers', () => {
    expect(pickRealName('Customer', '+919876543210', 'Anita')).toBe('Anita');
    expect(pickRealName('Customer', null)).toBe('');
  });
});
