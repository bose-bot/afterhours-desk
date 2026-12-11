import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, validSignup } from './helpers.js';
import { ownerKey } from '../src/owner.js';
import { buildSystemPrompt } from '../src/prompt.js';
import { SYMPTOMS, practiceCalls, callerGuide } from '../src/callers.js';
import { TRADES, TRADE_CODES } from '../src/trades.js';

const shop = (trade, extra = {}) => ({ business: 'Queen City Pros', status: 'active', details: { trade, area: 'Cincinnati', schedule: { days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00', timezone: 'America/New_York' }, ...extra } });

const KINDS = [
  /Doesn't know the words or isn't sure what's wrong/,
  /Knows the trade \(contractor, property manager/,
  /Elderly, hard of hearing or soft-spoken/,
  /Limited English or a strong accent/,
  /Upset or angry/,
  /Panicking: safety rules come first/,
  /Chatty or talks a lot/,
  /Only wants a price/,
  /A child or teenager/,
  /Calling for someone else/,
  /Doesn't know the full address/,
  /Bad line, noisy background/,
  /Asks if you're a robot/,
];

for (const code of TRADE_CODES) {
  test(`${code}: the script teaches the receptionist to adapt to every kind of caller, in that trade's words`, () => {
    const p = buildSystemPrompt(shop(code, code === 'other' ? { businessType: 'dental clinic' } : {}));
    for (const k of KINDS) assert.match(p, k);
    assert.ok(p.includes(SYMPTOMS[code][0]), 'plain questions for this trade');
    assert.match(p, /Caller who isn't sure:/);
    assert.match(p, /Elderly caller:/);
    assert.match(p, /Upset caller:/);
    assert.match(p, /Expert caller:/);
    assert.match(p, /Never make anyone feel silly/);
  });
}

test('every trade has plain-language questions and eight practice calls', () => {
  for (const code of TRADE_CODES) {
    assert.ok(SYMPTOMS[code]?.length >= 2, code);
    const calls = practiceCalls(TRADES[code]);
    assert.equal(calls.length, 8);
    for (const c of calls) assert.ok(c.who && c.say && c.expect, `${code}: ${c.who}`);
  }
  assert.match(practiceCalls(TRADES.plumbing).find((c) => c.who === 'Emergency').say, /electrical panel/);
});

test('the transfer hint appears for upset callers only when the shop has an on-call number', () => {
  assert.match(callerGuide(TRADES.hvac, { canTransfer: true }), /follow the transfer rules/);
  assert.doesNotMatch(callerGuide(TRADES.hvac, { canTransfer: false }), /transfer/);
});

test('the caller guide works with every country and language', () => {
  for (const country of ['US', 'CA', 'GB', 'AU', 'AE', 'SA', 'IN']) {
    const p = buildSystemPrompt(shop('plumbing', { country }));
    assert.match(p, /EVERY KIND OF CALLER/, country);
  }
  assert.match(buildSystemPrompt(shop('hvac', { country: 'IN' })), /EVERY KIND OF CALLER/);
});

test('owners see the practice calls on their dashboard', async () => {
  const t = await startApp();
  try {
    const r = await t.req('POST', '/api/signup', { body: validSignup({ trade: 'electrical' }) });
    await t.idle();
    const id = r.json.client.id;
    const dash = (await t.req('GET', `/api/owner/${id}?key=${ownerKey(t.config, id)}`)).json;
    assert.equal(dash.practice.length, 8);
    assert.deepEqual(dash.practice.map((p) => p.who).slice(0, 3), ["Not sure what's wrong", 'The expert', 'Elderly caller']);
    assert.match(dash.practice[0].say, /half my lights stopped working/);
  } finally { await t.close(); }
});
