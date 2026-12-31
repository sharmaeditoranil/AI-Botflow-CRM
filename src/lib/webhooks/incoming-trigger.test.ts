import { describe, expect, it } from 'vitest';
import {
  extractValueByPath,
  extractTemplateVariables,
  generateIncomingWebhookSecret,
  safeCompareSecrets,
  INCOMING_WEBHOOK_SECRET_PREFIX,
  findSmartService,
  findSmartCity,
  findSmartMessage,
  findSmartEmail,
  extractLeadSummary,
  flattenPayload,
  detectWebhookFields,
  extractWebhookIdempotencyKey,
  isIgnorableWebhookEvent,
  findSmartName,
} from './incoming-trigger';

describe('generateIncomingWebhookSecret', () => {
  it('generates a secret prefixed with whsec_', () => {
    const secret = generateIncomingWebhookSecret();
    expect(secret.startsWith(INCOMING_WEBHOOK_SECRET_PREFIX)).toBe(true);
    expect(secret.length).toBeGreaterThan(20);
  });

  it('generates unique secrets on each call', () => {
    const s1 = generateIncomingWebhookSecret();
    const s2 = generateIncomingWebhookSecret();
    expect(s1).not.toBe(s2);
  });
});

describe('safeCompareSecrets', () => {
  it('returns true for matching secrets', () => {
    const secret = 'whsec_test1234567890';
    expect(safeCompareSecrets(secret, secret)).toBe(true);
  });

  it('returns false for mismatched secrets or lengths', () => {
    expect(safeCompareSecrets('whsec_abc', 'whsec_xyz')).toBe(false);
    expect(safeCompareSecrets('whsec_abc', 'whsec_abcd')).toBe(false);
    expect(safeCompareSecrets('', 'whsec_abc')).toBe(false);
  });
});

describe('extractValueByPath', () => {
  const payload = {
    event: 'order.created',
    customer: {
      name: 'John Doe',
      mobile: '+919876543210',
      address: {
        city: 'Mumbai',
        zip: 400001,
      },
    },
    items: [
      { name: 'T-Shirt', price: 499 },
      { name: 'Jeans', price: 999 },
    ],
    order: {
      id: 'ORD-9871',
      is_paid: true,
      amount: 1498,
    },
  };

  it('extracts top-level properties', () => {
    expect(extractValueByPath(payload, 'event')).toBe('order.created');
  });

  it('extracts nested dot-notation paths', () => {
    expect(extractValueByPath(payload, 'customer.name')).toBe('John Doe');
    expect(extractValueByPath(payload, 'customer.mobile')).toBe('+919876543210');
    expect(extractValueByPath(payload, 'customer.address.city')).toBe('Mumbai');
  });

  it('converts numbers and booleans to strings', () => {
    expect(extractValueByPath(payload, 'customer.address.zip')).toBe('400001');
    expect(extractValueByPath(payload, 'order.is_paid')).toBe('true');
    expect(extractValueByPath(payload, 'order.amount')).toBe('1498');
  });

  it('extracts array items with bracket notation and dot notation', () => {
    expect(extractValueByPath(payload, 'items[0].name')).toBe('T-Shirt');
    expect(extractValueByPath(payload, 'items.1.name')).toBe('Jeans');
  });

  it('handles case-insensitive matching on the final token', () => {
    expect(extractValueByPath(payload, 'customer.Mobile')).toBe('+919876543210');
    expect(extractValueByPath(payload, 'customer.NAME')).toBe('John Doe');
  });

  it('returns null for missing paths or invalid input', () => {
    expect(extractValueByPath(payload, 'customer.phone_missing')).toBeNull();
    expect(extractValueByPath(payload, 'unknown.deep.path')).toBeNull();
    expect(extractValueByPath(null, 'phone')).toBeNull();
    expect(extractValueByPath(payload, '')).toBeNull();
  });
});

describe('extractTemplateVariables', () => {
  const payload = {
    customer: {
      first_name: 'Anil',
      order_id: 'WB-500',
    },
    total: '₹2,500',
  };

  it('extracts mapped values in ascending positional index order', () => {
    const mappings = {
      '1': 'customer.first_name',
      '2': 'customer.order_id',
      '3': 'total',
    };
    const { params, mappedValues } = extractTemplateVariables(payload, mappings);

    expect(params).toEqual(['Anil', 'WB-500', '₹2,500']);
    expect(mappedValues).toEqual({
      '1': 'Anil',
      '2': 'WB-500',
      '3': '₹2,500',
    });
  });

  it('handles static values prefixed with static:', () => {
    const mappings = {
      '1': 'customer.first_name',
      '2': 'static:Flash Sale 50% Off',
    };
    const { params, mappedValues } = extractTemplateVariables(payload, mappings);

    expect(params).toEqual(['Anil', 'Flash Sale 50% Off']);
    expect(mappedValues).toEqual({
      '1': 'Anil',
      '2': 'Flash Sale 50% Off',
    });
  });

  it('substitutes fallback when mapping path is not found in payload', () => {
    const mappings = {
      '1': 'customer.unknown_field',
      '2': 'total',
    };
    const { params } = extractTemplateVariables(payload, mappings);
    expect(params).toEqual(["Sir/Ma'am", '₹2,500']);
  });
});

describe('Smart Lead Field Extraction', () => {
  it('extracts service, city, message, and email from common payload shapes', () => {

    const formPayload = {
      name: 'Rohan Verma',
      mobile: '9876543210',
      service_name: 'Digital Marketing',
      city: 'Delhi',
      extra_message: 'Please send pricing plans and case studies',
      email: 'rohan@example.com',
      budget: '25,000',
    };

    expect(findSmartService(formPayload)).toBe('Digital Marketing');
    expect(findSmartCity(formPayload)).toBe('Delhi');
    expect(findSmartMessage(formPayload)).toBe('Please send pricing plans and case studies');
    expect(findSmartEmail(formPayload)).toBe('rohan@example.com');

    const summary = extractLeadSummary(formPayload);
    expect(summary.service).toBe('Digital Marketing');
    expect(summary.city).toBe('Delhi');
    expect(summary.message).toBe('Please send pricing plans and case studies');
    expect(summary.email).toBe('rohan@example.com');
    expect(summary.formattedNote).toContain('• Service: Digital Marketing');
    expect(summary.formattedNote).toContain('• City: Delhi');
    expect(summary.formattedNote).toContain('• Extra Message: Please send pricing plans and case studies');
    expect(summary.formattedNote).toContain('• Budget: 25,000');
  });

  it('handles nested objects for service and city (e.g. lead.service, fields.city)', () => {

    const nestedPayload = {
      lead: {
        service: 'Hair Transplant',
        city: 'Jaipur',
      },
      notes: {
        comments: 'Weekend consultation required',
      },
    };

    expect(findSmartService(nestedPayload)).toBe('Hair Transplant');
    expect(findSmartCity(nestedPayload)).toBe('Jaipur');
    expect(findSmartMessage(nestedPayload)).toBe('Weekend consultation required');
  });
});

describe('Universal Webhook Payload Flattening & Field Detection', () => {
  const universalPayload = {
    name: 'Anil Sharma',
    phone: '+919876543210',
    email: 'anil@example.com',
    amount: '4999.00',
    secret: 'whsec_secret123',
    token: 'jwt_token_abc',
    payment: {
      id: 'pay_987654321',
      status: 'captured',
      method: 'upi',
    },
    customer: {
      name: 'Anil Sharma',
      address: {
        city: 'Mumbai',
        pincode: '400001',
      },
    },
    order: {
      id: 'ord_123456',
      items: [
        { name: 'CRM Pro Plan', price: 4999 },
      ],
    },
  };

  it('flattens complex nested payloads into dot-notation paths', () => {
    const flat = flattenPayload(universalPayload);

    expect(flat['name']).toBe('Anil Sharma');
    expect(flat['phone']).toBe('+919876543210');
    expect(flat['email']).toBe('anil@example.com');
    expect(flat['amount']).toBe('4999.00');
    expect(flat['payment.id']).toBe('pay_987654321');
    expect(flat['payment.status']).toBe('captured');
    expect(flat['customer.name']).toBe('Anil Sharma');
    expect(flat['customer.address.city']).toBe('Mumbai');
    expect(flat['order.id']).toBe('ord_123456');
    expect(flat['order.items.0.name']).toBe('CRM Pro Plan');
    expect(flat['order.items.0.price']).toBe(4999);
  });

  it('detects available webhook fields excluding sensitive tokens', () => {
    const fields = detectWebhookFields(universalPayload);

    expect(fields).toContain('name');
    expect(fields).toContain('phone');
    expect(fields).toContain('email');
    expect(fields).toContain('amount');
    expect(fields).toContain('payment.id');
    expect(fields).toContain('customer.name');
    expect(fields).toContain('order.id');

    // Sensitive keys must be excluded
    expect(fields).not.toContain('secret');
    expect(fields).not.toContain('token');
  });

  it('extracts values using webhook. prefix and {{webhook.}} placeholders', () => {
    expect(extractValueByPath(universalPayload, 'webhook.name')).toBe('Anil Sharma');
    expect(extractValueByPath(universalPayload, 'webhook.amount')).toBe('4999.00');
    expect(extractValueByPath(universalPayload, 'webhook.payment.id')).toBe('pay_987654321');
    expect(extractValueByPath(universalPayload, '{{webhook.order.id}}')).toBe('ord_123456');
    expect(extractValueByPath(universalPayload, 'webhook.customer.address.city')).toBe('Mumbai');

    // Non-existent field returns null safely without throwing
    expect(extractValueByPath(universalPayload, 'webhook.non_existent_field')).toBeNull();
  });

  it('extracts template variables mapped to webhook.* fields accurately', () => {
    const mappings = {
      '1': 'webhook.name',
      '2': 'webhook.amount',
      '3': 'webhook.payment.id',
      '4': 'webhook.missing_field',
    };

    const { params, mappedValues } = extractTemplateVariables(universalPayload, mappings, 'Anil Sharma');

    expect(params[0]).toBe('Anil Sharma');
    expect(params[1]).toBe('4999.00');
    expect(params[2]).toBe('pay_987654321');
    // Missing field falls back safely without crash
    expect(params[3]).toBe('Anil Sharma');

    expect(mappedValues['1']).toBe('Anil Sharma');
    expect(mappedValues['2']).toBe('4999.00');
    expect(mappedValues['3']).toBe('pay_987654321');
  });
});

describe('Razorpay Deeply Nested Webhook Payload Mapping', () => {
  const razorpayPayload = {
    event: 'payment.captured',
    entity: 'event',
    account_id: 'acc_Rz5d8k2Zpx03BM',
    created_at: 1790958356,
    payload: {
      payment: {
        entity: {
          id: 'pay_Tj6ZOLi3Va22SE',
          fee: 50,
          tax: 8,
          amount: 2100,
          currency: 'INR',
          order_id: 'order_Tj6YdkfV7om7oZ',
          contact: '+918292418121',
          email: 'priyankadevisharma@gmail.com',
          notes: {
            type: 'masterclass_ticket',
            title: 'Wedding Photo & Video Editing Me AI Ka Sahi Use',
            student: 'Priyanka',
          },
        },
      },
    },
  };

  it('correctly resolves amount in rupees from paise in Razorpay payload', () => {
    // 2100 paise -> 21 rupees
    expect(extractValueByPath(razorpayPayload, 'amount')).toBe('21');
    expect(extractValueByPath(razorpayPayload, 'webhook.amount')).toBe('21');
    expect(extractValueByPath(razorpayPayload, 'payload.payment.entity.amount')).toBe('21');
  });

  it('correctly resolves order.id and payment.id from nested Razorpay payload', () => {
    expect(extractValueByPath(razorpayPayload, 'order.id')).toBe('order_Tj6YdkfV7om7oZ');
    expect(extractValueByPath(razorpayPayload, 'webhook.order.id')).toBe('order_Tj6YdkfV7om7oZ');
    expect(extractValueByPath(razorpayPayload, 'webhook.order_id')).toBe('order_Tj6YdkfV7om7oZ');

    expect(extractValueByPath(razorpayPayload, 'payment.id')).toBe('pay_Tj6ZOLi3Va22SE');
    expect(extractValueByPath(razorpayPayload, 'webhook.payment.id')).toBe('pay_Tj6ZOLi3Va22SE');
  });

  it('correctly resolves course, title, and student from notes in Razorpay payload', () => {
    expect(extractValueByPath(razorpayPayload, 'course')).toBe('Wedding Photo & Video Editing Me AI Ka Sahi Use');
    expect(extractValueByPath(razorpayPayload, 'webhook.course')).toBe('Wedding Photo & Video Editing Me AI Ka Sahi Use');
    expect(extractValueByPath(razorpayPayload, 'title')).toBe('Wedding Photo & Video Editing Me AI Ka Sahi Use');
    expect(extractValueByPath(razorpayPayload, 'student')).toBe('Priyanka');
    expect(extractValueByPath(razorpayPayload, 'webhook.student')).toBe('Priyanka');
  });

  it('correctly formats created_at Unix timestamp into readable date', () => {
    expect(extractValueByPath(razorpayPayload, 'created_at')).toBe('1790958356');
    const formatted = extractValueByPath(razorpayPayload, 'date');
    expect(formatted).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
  });
});

describe('extractWebhookIdempotencyKey & isIgnorableWebhookEvent', () => {
  it('extracts payment ID as idempotency key from Razorpay payload', () => {
    const payload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_Tj6ZOLi3Va22SE',
            amount: 2100,
          },
        },
      },
    };
    const res = extractWebhookIdempotencyKey(payload);
    expect(res.key).toBe('pay_pay_Tj6ZOLi3Va22SE');
    expect(res.identifier).toBe('pay_Tj6ZOLi3Va22SE');
    expect(res.type).toBe('payment');
  });

  it('extracts order ID when payment ID is absent', () => {
    const payload = {
      event: 'order.paid',
      order: {
        id: 'order_12345678',
      },
    };
    const res = extractWebhookIdempotencyKey(payload);
    expect(res.key).toBe('order_order_12345678');
    expect(res.identifier).toBe('order_12345678');
    expect(res.type).toBe('order');
  });

  it('extracts x-razorpay-event-id from headers if present', () => {
    const headers = new Headers();
    headers.set('x-razorpay-event-id', 'evt_abc123');
    const res = extractWebhookIdempotencyKey({}, headers);
    expect(res.key).toBe('rzp_evt_evt_abc123');
    expect(res.type).toBe('header');
  });

  it('detects ignorable failure events', () => {
    expect(isIgnorableWebhookEvent({ event: 'payment.failed' })).toBe(true);
    expect(isIgnorableWebhookEvent({ event: 'order.cancelled' })).toBe(true);
    expect(isIgnorableWebhookEvent({ event: 'payment.captured' })).toBe(false);
    expect(isIgnorableWebhookEvent({ event: 'order.paid' })).toBe(false);
  });
});




describe('cleanPhone / findSmartPhone — international numbers', () => {
  it('never prepends 91 to a number that already has a country code', async () => {
    const { cleanPhone } = await import('./incoming-trigger');
    expect(cleanPhone('+6591234567')).toBe('+6591234567'); // Singapore, 10 digits starting 6
    expect(cleanPhone('+1 (702) 555-1234')).toBe('+17025551234');
    expect(cleanPhone('00447911123456')).toBe('+447911123456');
  });
  it('still defaults bare Indian mobiles to +91', async () => {
    const { cleanPhone } = await import('./incoming-trigger');
    expect(cleanPhone('9876543210')).toBe('+919876543210');
    expect(cleanPhone('09876543210')).toBe('+919876543210');
  });
  it('does not default to +91 for non-INR (international) Razorpay payments', async () => {
    const { findSmartPhone } = await import('./incoming-trigger');
    const payload = { payload: { payment: { entity: { currency: 'USD', contact: '+6591234567' } } } };
    expect(findSmartPhone(payload)).toBe('+6591234567');
    const bare = { payload: { payment: { entity: { currency: 'USD', contact: '7025551234' } } } };
    expect(findSmartPhone(bare)).toBe('+7025551234');
  });
});

describe('findSmartName on Razorpay payment events', () => {
  const rzp = (entity: Record<string, unknown>) => ({
    entity: 'event',
    account_id: 'acc_TEST123',
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: 'pay_1', amount: 49900, currency: 'INR', contact: '+919812345678',
          email: 'buyer@example.com', ...entity,
        },
      },
    },
  });

  it('reads plain notes keys', () => {
    expect(findSmartName(rzp({ notes: { student: 'Priyanka' } }))).toBe('Priyanka');
    expect(findSmartName(rzp({ notes: { name: 'Rahul Verma' } }))).toBe('Rahul Verma');
    expect(findSmartName(rzp({ notes: { Name: 'Rahul Verma' } }))).toBe('Rahul Verma');
    expect(findSmartName(rzp({ notes: { customer_name: 'Amit Singh' } }))).toBe('Amit Singh');
  });

  it('reads Payment Page field labels with spaces and capitals', () => {
    expect(findSmartName(rzp({ notes: { 'Full Name': 'Sunita Devi' } }))).toBe('Sunita Devi');
    expect(findSmartName(rzp({ notes: { 'Your Name': 'Sunita Devi' } }))).toBe('Sunita Devi');
    expect(findSmartName(rzp({ notes: { "Student's Full Name": 'Aarav Gupta' } }))).toBe('Aarav Gupta');
  });

  it('joins first and last name instead of dropping the surname', () => {
    expect(findSmartName(rzp({ notes: { first_name: 'Neha', last_name: 'Sharma' } }))).toBe('Neha Sharma');
    expect(findSmartName(rzp({ notes: { 'First Name': 'Neha', 'Last Name': 'Sharma' } }))).toBe('Neha Sharma');
  });

  it('prefers the typed name over the card-holder name', () => {
    expect(
      findSmartName(rzp({ card: { name: 'MOHIT KUMAR', last4: '1111' }, notes: { name: 'Riya Kumari' } })),
    ).toBe('Riya Kumari');
  });

  it('ignores labels that are not a person (course, plan, father)', () => {
    expect(
      findSmartName(rzp({ notes: { 'Course Name': 'AI Editing Masterclass', "Father's Name": 'Ramesh', 'Full Name': 'Kavya' } })),
    ).toBe('Kavya');
    expect(findSmartName(rzp({ notes: { 'Course Name': 'AI Editing Masterclass' } }))).toBeNull();
  });

  it('falls back to the customer object, then the card-holder name', () => {
    const link = {
      entity: 'event', account_id: 'acc_TEST123', event: 'payment_link.paid',
      payload: {
        payment_link: { entity: { id: 'plink_1', customer: { name: 'Deepak Yadav', contact: '+919800000000' }, notes: [] } },
        payment: { entity: { id: 'pay_2', notes: [] } },
      },
    };
    expect(findSmartName(link)).toBe('Deepak Yadav');
    expect(findSmartName(rzp({ card: { name: 'MOHIT KUMAR' }, notes: [] }))).toBe('Mohit Kumar');
  });

  it('skips placeholders, emails and phone numbers', () => {
    expect(findSmartName(rzp({ notes: { name: 'NA' }, card: { name: 'Cardholder' } }))).toBeNull();
    expect(findSmartName(rzp({ notes: { name: 'buyer@example.com' } }))).toBeNull();
    expect(findSmartName(rzp({ notes: { name: '9812345678' } }))).toBeNull();
    expect(findSmartName(rzp({ notes: [] }))).toBeNull();
  });

  it('a configured "name" path still prefers the typed name over the card name', () => {
    const payload = rzp({ card: { name: 'MOHIT KUMAR' }, notes: { 'Full Name': 'Riya Kumari' } });
    expect(findSmartName(payload, 'name')).toBe('Riya Kumari');
    expect(findSmartName(payload, '{{webhook.name}}')).toBe('Riya Kumari');
    // A specific path is still honoured.
    expect(findSmartName(payload, 'payload.payment.entity.card.name')).toBe('MOHIT KUMAR');
  });

  it('tidies all-caps or all-lowercase names', () => {
    expect(findSmartName(rzp({ notes: { name: 'NEHA SHARMA' } }))).toBe('Neha Sharma');
    expect(findSmartName(rzp({ notes: { name: 'neha sharma' } }))).toBe('Neha Sharma');
    expect(findSmartName(rzp({ notes: { name: 'Neha McKenzie' } }))).toBe('Neha McKenzie');
  });

  it('a template variable mapped to "name" uses the typed name, not the card name', () => {
    const payload = rzp({ card: { name: 'MOHIT KUMAR' }, notes: { 'Full Name': 'Riya Kumari' } });
    const name = findSmartName(payload);
    const { params } = extractTemplateVariables(payload, { '1': 'name', '2': '{{webhook.name}}' }, name);
    expect(params).toEqual(['Riya Kumari', 'Riya Kumari']);
  });
});

describe('findSmartName on generic webhooks', () => {
  it('joins first and last name', () => {
    expect(findSmartName({ first_name: 'Neha', last_name: 'Sharma', phone: '9812345678' })).toBe('Neha Sharma');
  });
  it('still prefers a full name field', () => {
    expect(findSmartName({ name: 'Rahul Verma', first_name: 'Rahul' })).toBe('Rahul Verma');
  });
});
