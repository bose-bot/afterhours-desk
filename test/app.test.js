import { test } from 'node:test';
import assert from 'node:assert/strict';
import webpush from 'web-push';
import { startApp, validSignup, SECRET } from './helpers.js';
import { ownerKey } from '../src/owner.js';
import { callBrief, shortWindow } from '../src/brief.js';

const KEYS = webpush.generateVAPIDKeys();
const PUSH = { VAPID_PUBLIC_KEY: KEYS.publicKey, VAPID_PRIVATE_KEY: KEYS.privateKey };
const SUB = (n = 1) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`, keys: { p256dh: 'BOr4nd0mPublicKey', auth: 'authsecret' } });

async function liveShop(t, over = {}) {
  const r = await t.req('POST', '/api/signup', { body: validSignup(over) });
  await t.idle();
  return t.db.getClient(r.json.client.id);
}
const owner = (t, c) => `?key=${ownerKey(t.config, c.id)}`;
const hook = (t, id, message) => t.req('POST', `/api/vapi/webhook?client=${id}&token=${SECRET}`, { body: { message } });
const tool = async (t, id, callId, name, args) => JSON.parse((await hook(t, id, { type: 'tool-calls', call: { id: callId }, toolCallList: [{ id: 'x', function: { name, arguments: args } }] })).json.results[0].result);
function pushes(t) {
  const sent = [];
  t.app.locals.deps.pushImpl = async (sub, payload, opts) => {
    if (sub.endpoint.includes('gone')) { const e = new Error('Gone'); e.statusCode = 410; throw e; }
    sent.push({ sub, payload: JSON.parse(payload), opts });
  };
  return sent;
}

// ---- Short summaries
test('a call is boiled down to one line an owner understands', () => {
  const booked = callBrief({ items: [{ id: 'b1', kind: 'booking', caller_name: 'Laura Smith', slot_label: 'Wednesday, December 16, 8 AM to 10 AM', issue: 'No heat in the house, thermostat blank', urgency: 'Routine' }] });
  assert.deepEqual([booked.kind, booked.title, booked.body], ['booked', '📅 Booked · Laura Smith', 'Wed Dec 16, 8–10 AM · No heat in the house, thermostat blank']);
  const em = callBrief({ items: [{ id: 'm1', kind: 'message', caller_name: 'Dana', issue: 'Smells gas in the kitchen', urgency: 'Emergency' }, { kind: 'booking', caller_name: 'Dana', slot_label: 'x' }] });
  assert.equal(em.kind, 'emergency', 'emergencies come first');
  assert.equal(em.title, '🚨 Emergency · Dana');
  assert.match(em.body, /call back now$/);
  assert.equal(callBrief({ items: [{ kind: 'message', caller_phone: '+15135550177', issue: 'Wants a quote', urgency: 'Priority' }] }).title, '⚠️ Urgent call back · (513) 555-0177');
  assert.equal(callBrief({ durationS: 6, callerPhone: '+15135550166' }).kind, 'hangup');
  const info = callBrief({ summary: 'The caller asked about opening hours. The assistant gave them. The call ended politely.', callerPhone: '+15135550100', durationS: 60 });
  assert.equal(info.body, 'The caller asked about opening hours.');
  assert.equal(callBrief({ summary: 'Caller cancelled their Wednesday visit.', durationS: 50 }).kind, 'changed');
  assert.equal(shortWindow('Friday, December 11, 10 AM to 12 PM'), 'Fri Dec 11, 10 AM–12 PM');
});

// ---- Notifications
test('the owner turns on notifications, and gets a pop-up with a one-line summary the moment a call ends', async () => {
  const t = await startApp({ env: PUSH });
  try {
    const sent = pushes(t);
    const c = await liveShop(t);
    const dash = (await t.req('GET', `/api/owner/${c.id}${owner(t, c)}`)).json;
    assert.equal(dash.app.pushKey, KEYS.publicKey);
    assert.equal(dash.app.devices, 0);

    const on = await t.req('POST', `/api/owner/${c.id}/push${owner(t, c)}`, { body: { subscription: SUB(1), label: 'iPhone' } });
    assert.equal(on.status, 200, JSON.stringify(on.json));
    assert.equal(sent.at(-1).payload.title, '✅ Notifications are on', 'a test pop-up confirms it works');

    const slot = (await tool(t, c.id, 'call_9', 'check_availability', {})).slots[0];
    await tool(t, c.id, 'call_9', 'book_appointment', { name: 'Laura Smith', phone: '513-555-0191', address: '412 Elm St', issue: 'No heat', urgency: 'Routine', slot_start: slot.slot_start });
    await hook(t, c.id, { type: 'end-of-call-report', call: { id: 'call_9', customer: { number: '+15135550191' } }, durationSeconds: 95, analysis: { summary: 'Laura booked a visit for no heat.' } });
    await t.idle();
    const p = sent.at(-1);
    assert.equal(p.payload.title, '📅 Booked · Laura Smith');
    assert.match(p.payload.body, /· No heat$/);
    assert.match(p.payload.url, new RegExp(`/my/${c.id}\\?key=.+#item-`), 'tapping opens that booking in the app');
    assert.equal(p.sub.endpoint, SUB(1).endpoint);
    assert.equal(p.opts.vapidDetails.publicKey, KEYS.publicKey);

    // Emergencies are sent as high urgency.
    await tool(t, c.id, 'call_10', 'take_message', { name: 'Dana', phone: '513-555-0177', issue: 'Gas smell', urgency: 'Emergency' });
    await hook(t, c.id, { type: 'end-of-call-report', call: { id: 'call_10', customer: { number: '+15135550177' } }, durationSeconds: 60 });
    await t.idle();
    assert.equal(sent.at(-1).payload.title, '🚨 Emergency · Dana');
    assert.equal(sent.at(-1).opts.urgency, 'high');

    // The call list shows the same short line.
    const calls = (await t.req('GET', `/api/owner/${c.id}${owner(t, c)}`)).json.calls;
    assert.equal(calls.find((k) => k.id === 'call_9').brief.title, '📅 Booked · Laura Smith');
  } finally { await t.close(); }
});

test('online bookings pop up too, every device gets it, and uninstalled devices are forgotten', async () => {
  const t = await startApp({ env: PUSH });
  try {
    const sent = pushes(t);
    const c = await liveShop(t);
    await t.req('GET', `/api/owner/${c.id}${owner(t, c)}`);
    for (const s of [SUB(1), SUB(2), { ...SUB(3), endpoint: 'https://fcm.googleapis.com/fcm/send/gone-3' }]) await t.req('POST', `/api/owner/${c.id}/push${owner(t, c)}`, { body: { subscription: s } });
    sent.length = 0;
    const page = (await t.req('GET', '/api/book/maple-row-heating-and-air')).json;
    await t.req('POST', '/api/book/maple-row-heating-and-air', { body: { slot_start: page.slots[0].slot_start, name: 'Ben Ray', phone: '513-555-0132', address: '1 Main St', issue: 'AC tune-up' } });
    await t.idle();
    assert.equal(sent.length, 2, 'two working devices');
    assert.ok(sent.every((s) => s.payload.title === '📅 Booked online · Ben Ray'));
    assert.deepEqual((await t.db.getClient(c.id)).details.pushSubs.map((s) => s.endpoint), [SUB(1).endpoint, SUB(2).endpoint]);

    assert.equal((await t.req('DELETE', `/api/owner/${c.id}/push${owner(t, c)}`, { body: { endpoint: SUB(2).endpoint } })).json.devices, 1);
    assert.equal((await t.req('POST', `/api/owner/${c.id}/push${owner(t, c)}`, { body: { subscription: { endpoint: 'http://not-https' } } })).status, 400);
  } finally { await t.close(); }
});

// ---- The installable app
test('the dashboard installs as an app: manifest with the shop\'s name and private start page, icons, service worker', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    const page = await t.req('GET', `/my/${c.id}${owner(t, c)}`);
    assert.match(page.text, new RegExp(`<link rel="manifest" href="/my/${c.id}/manifest\\.webmanifest\\?key=`));
    assert.match(page.text, /apple-touch-icon/);
    assert.doesNotMatch((await t.req('GET', `/my/${c.id}?key=wrong`)).text, /rel="manifest"/, 'no manifest without the right key');

    const m = await t.req('GET', `/my/${c.id}/manifest.webmanifest${owner(t, c)}`);
    assert.equal(m.status, 200);
    const man = JSON.parse(m.text);
    assert.equal(man.display, 'standalone');
    assert.equal(man.name, 'Maple Row Heating & Air · AfterHours');
    assert.equal(man.start_url, `/my/${c.id}?key=${encodeURIComponent(ownerKey(t.config, c.id))}`);
    assert.ok(man.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
    assert.equal((await t.req('GET', `/my/${c.id}/manifest.webmanifest?key=nope`)).status, 404);

    assert.match((await t.req('GET', '/sw.js')).text, /showNotification/);
    for (const f of ['/app/icon-192.png', '/app/icon-512.png', '/app/badge-96.png']) assert.equal((await t.req('GET', f)).status, 200, f);

    const setup = (await t.req('GET', `/api/owner/${c.id}${owner(t, c)}`)).json.setup;
    assert.ok(setup.steps.some((s) => s.id === 'app' && !s.done));
  } finally { await t.close(); }
});

test('without push keys the server says notifications are not set up', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    assert.equal((await t.req('GET', `/api/owner/${c.id}${owner(t, c)}`)).json.app.pushKey, '');
    assert.equal((await t.req('POST', `/api/owner/${c.id}/push${owner(t, c)}`, { body: { subscription: SUB(1) } })).status, 501);
  } finally { await t.close(); }
});
