import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, validSignup, SECRET } from './helpers.js';
import { ownerKey, appUrl } from '../src/owner.js';
import { customersOf } from '../src/ownerapp.js';

const SMS = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_SMS_FROM: '+15135550000' };
async function liveShop(t) {
  const r = await t.req('POST', '/api/signup', { body: validSignup() });
  await t.idle();
  return t.db.getClient(r.json.client.id);
}
const k = (t, c) => `?key=${ownerKey(t.config, c.id)}`;
const tool = async (t, id, callId, name, args) => JSON.parse((await t.req('POST', `/api/vapi/webhook?client=${id}&token=${SECRET}`, { body: { message: { type: 'tool-calls', call: { id: callId }, toolCallList: [{ id: 'x', function: { name, arguments: args } }] } } })).json.results[0].result);
function texts(t) {
  const sent = [];
  t.app.locals.deps.syncFetch = async (url, opts) => { if (String(url).endsWith('/Messages.json')) { const f = new URLSearchParams(opts.body); sent.push({ to: f.get('To'), body: f.get('Body') }); } return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }; };
  return sent;
}

test('the app opens with the shop key, and installs from the same manifest', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    assert.match(appUrl(t.config, c), new RegExp(`/a/${c.id}\\?key=`));
    const page = await t.req('GET', `/a/${c.id}${k(t, c)}`);
    assert.equal(page.status, 200);
    assert.match(page.text, /data-tab="customers"/);
    assert.match(page.text, /rel="manifest" href="\/my\//);
    assert.doesNotMatch((await t.req('GET', `/a/${c.id}?key=bad`)).text, /rel="manifest"/);
  } finally { await t.close(); }
});

test('customers: everyone who called or booked, merged by number, with history and notes', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    const slot = (await tool(t, c.id, 'c1', 'check_availability', {})).slots[0];
    await tool(t, c.id, 'c1', 'book_appointment', { name: 'Laura Smith', phone: '513-555-0191', address: '412 Elm St', issue: 'No heat', urgency: 'Routine', slot_start: slot.slot_start });
    await tool(t, c.id, 'c2', 'take_message', { name: '', phone: '(513) 555-0191', issue: 'Thermostat question', urgency: 'Routine' });
    await tool(t, c.id, 'c3', 'take_message', { name: 'Joe Park', phone: '513-555-0123', issue: 'Quote', urgency: 'Routine' });
    await t.db.saveCall({ id: 'k1', clientId: c.id, callerPhone: '+15135550191', summary: 'Laura asked about her visit.', durationS: 40 });

    const r = (await t.req('GET', `/api/owner/${c.id}/customers${k(t, c)}`)).json;
    assert.equal(r.total, 2);
    const laura = r.customers.find((x) => x.phone === '+15135550191');
    assert.deepEqual([laura.name, laura.address, laura.visits, laura.messages, laura.calls], ['Laura Smith', '412 Elm St', 1, 1, 1]);
    assert.equal(laura.upcoming.slot_start, slot.slot_start);
    assert.equal(laura.history.length, 3);

    assert.equal((await t.req('POST', `/api/owner/${c.id}/customers/note${k(t, c)}`, { body: { phone: '513-555-0191', note: 'Gate code 4512. Dog in yard.' } })).status, 200);
    const again = (await t.req('GET', `/api/owner/${c.id}/customers?q=gate${k(t, c).replace('?', '&')}`)).json;
    assert.equal(again.customers.length, 1);
    assert.equal(again.customers[0].note, 'Gate code 4512. Dog in yard.');
    assert.equal((await t.req('POST', `/api/owner/${c.id}/customers/note${k(t, c)}`, { body: { phone: 'nope', note: 'x' } })).status, 400);
  } finally { await t.close(); }
});

test('the owner adds a job they took themselves, and can text the customer', async () => {
  const t = await startApp({ env: SMS });
  try {
    const sent = texts(t);
    const c = await liveShop(t);
    const slots = (await t.req('GET', `/api/owner/${c.id}/slots${k(t, c)}`)).json.slots;
    assert.ok(slots.length > 5);
    const bad = await t.req('POST', `/api/owner/${c.id}/bookings${k(t, c)}`, { body: { name: '', phone: 'x', issue: '', slot_start: slots[0].slot_start } });
    assert.equal(bad.status, 400);
    assert.ok(bad.json.errors.name && bad.json.errors.phone && bad.json.errors.issue);
    const r = await t.req('POST', `/api/owner/${c.id}/bookings${k(t, c)}`, { body: { name: 'Walk-in Wally', phone: '513-555-0144', address: '9 Oak St', issue: 'Tune-up', slot_start: slots[0].slot_start, textCustomer: true } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.texted, true);
    assert.equal(sent[0].to, '+15135550144');
    const items = (await t.req('GET', `/api/owner/${c.id}${k(t, c)}`)).json.items;
    assert.ok(items.some((b) => b.caller_name === 'Walk-in Wally' && b.slot_start === slots[0].slot_start));
    // The window is full now (one job per window), so it is no longer offered.
    assert.ok(!(await t.req('GET', `/api/owner/${c.id}/slots${k(t, c)}`)).json.slots.some((s) => s.slot_start === slots[0].slot_start));
    assert.equal((await t.req('POST', `/api/owner/${c.id}/bookings${k(t, c)}`, { body: { name: 'Bea Lee', phone: '513-555-0145', issue: 'Leak', slot_start: slots[0].slot_start } })).status, 409);
  } finally { await t.close(); }
});

test('the owner moves a visit to another time, then cancels it, texting the customer each time', async () => {
  const t = await startApp({ env: SMS });
  try {
    const sent = texts(t);
    const c = await liveShop(t);
    const slots = (await tool(t, c.id, 'c1', 'check_availability', {})).slots;
    await tool(t, c.id, 'c1', 'book_appointment', { name: 'Laura Smith', phone: '513-555-0191', address: '412 Elm St', issue: 'No heat', urgency: 'Routine', slot_start: slots[0].slot_start });
    await t.idle(); sent.length = 0;
    const visit = (await t.db.listBookings(c.id)).find((b) => b.kind === 'booking');

    // Its own window is offered when picking a new time, so "move" can also keep the same day.
    assert.ok((await t.req('GET', `/api/owner/${c.id}/slots?free=${encodeURIComponent(visit.slot_start)}&${k(t, c).slice(1)}`)).json.slots.some((s) => s.slot_start === visit.slot_start));

    const mv = await t.req('POST', `/api/owner/${c.id}/items/${visit.id}/move${k(t, c)}`, { body: { slot_start: slots[2].slot_start, textCustomer: true } });
    assert.equal(mv.status, 200, JSON.stringify(mv.json));
    assert.match(sent[0].body, /your visit has moved to/);
    const live = (await t.db.listBookings(c.id)).filter((b) => b.kind === 'booking');
    assert.equal(live.length, 1);
    assert.equal(live[0].slot_start, slots[2].slot_start);
    assert.equal(live[0].address, '412 Elm St', 'details carried over');

    const cx = await t.req('POST', `/api/owner/${c.id}/items/${live[0].id}/cancel${k(t, c)}`, { body: { textCustomer: true } });
    assert.equal(cx.status, 200);
    assert.match(sent[1].body, /has been cancelled/);
    assert.equal((await t.db.listBookings(c.id)).filter((b) => b.kind === 'booking').length, 0);
    assert.equal((await t.req('POST', `/api/owner/${c.id}/items/${live[0].id}/cancel${k(t, c)}`, { body: {} })).status, 404, 'only once');
  } finally { await t.close(); }
});

test('customersOf ignores entries without a usable number', () => {
  const client = { details: { country: 'US', customerNotes: { '+15135550100': 'VIP' } } };
  const list = customersOf(client, [{ kind: 'booking', caller_phone: '', caller_name: 'X', created_at: '2026-01-01' }, { kind: 'message', caller_phone: '513-555-0100', caller_name: 'Amy', issue: 'Hi', created_at: '2026-02-01' }], []);
  assert.equal(list.length, 1);
  assert.equal(list[0].note, 'VIP');
});
