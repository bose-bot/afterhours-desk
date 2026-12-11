import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, validSignup, SECRET } from './helpers.js';
import { ownerKey } from '../src/owner.js';
import { firstMessage, buildSystemPrompt } from '../src/prompt.js';
import { chosenVoice, speechSettings } from '../src/voice.js';
import { forwardingCodes, setupSteps } from '../src/setup.js';

const SMS = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_SMS_FROM: '+15135550000' };
async function liveShop(t, over = {}) {
  const r = await t.req('POST', '/api/signup', { body: validSignup(over) });
  await t.idle();
  return t.db.getClient(r.json.client.id);
}
const owner = (t, c) => `?key=${ownerKey(t.config, c.id)}`;
const save = (t, c, body) => t.req('POST', `/api/owner/${c.id}/settings${owner(t, c)}`, { body });
async function tool(t, id, name, args = {}, caller = '') {
  const r = await t.req('POST', `/api/vapi/webhook?client=${id}&token=${SECRET}`, { body: { message: { type: 'tool-calls', call: { id: 'c1', customer: { number: caller } }, toolCallList: [{ id: 'x', function: { name, arguments: args } }] } } });
  return JSON.parse(r.json.results[0].result);
}
const base = { business: 'Maple Row Heating & Air', status: 'active', details: { area: 'Mason', schedule: { days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00' } } };
const shop = (d) => ({ ...base, details: { ...base.details, ...d } });

// ---- Voice
test('the owner picks a voice, name, tone, pace and quiet line, and the live receptionist changes at once', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    const r = await save(t, c, { voiceId: 'Clara', agentName: 'Maya', tone: 'calm', pace: 'patient', quietLine: true });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(r.json.settings.greetingPreview, /this is Maya, the virtual assistant/);
    const [, , body] = t.vapi.calls.findLast(([n]) => n === 'updateAssistant');
    assert.deepEqual(body.voice, { provider: 'vapi', voiceId: 'Clara', version: 2 });
    assert.deepEqual(body.startSpeakingPlan, { waitSeconds: 0.8 });
    assert.equal(body.backgroundSound, 'off');
    assert.match(body.firstMessage, /^Thanks for calling Maple Row Heating & Air, this is Maya, the virtual assistant\. Calls are recorded/);
    assert.match(body.model.messages[0].content, /Your name is Maya/);
    assert.match(body.model.messages[0].content, /Sound calm and reassuring/);
    assert.match(body.model.messages[0].content, /Speak slowly and clearly/);

    // Switching back sends the defaults, so the change really undoes.
    await save(t, c, { pace: 'normal', quietLine: false, voiceId: '' });
    const [, , again] = t.vapi.calls.findLast(([n]) => n === 'updateAssistant');
    assert.deepEqual(again.startSpeakingPlan, { waitSeconds: 0.4 });
    assert.equal(again.backgroundSound, 'office');
    assert.equal(again.voice, undefined, 'back to the server default voice');
  } finally { await t.close(); }
});

test('bad voice settings are refused', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    const r = await save(t, c, { voiceId: 'Kylie', tone: 'grumpy', pace: 'fast', agentName: 'Robo 3000!', bookingMode: 'maybe' });
    assert.equal(r.status, 400);
    assert.ok(r.json.errors.voiceId && r.json.errors.tone && r.json.errors.pace && r.json.errors.agentName && r.json.errors.bookingMode);
  } finally { await t.close(); }
});

test('a custom greeting is used, with the recording notice added if it is missing', () => {
  assert.equal(firstMessage(shop({ greeting: 'Hi, Sai Heating here, how can I help?' })), 'Hi, Sai Heating here, how can I help? Calls are recorded so the team gets your details.');
  assert.equal(firstMessage(shop({ greeting: 'Sai Heating, this call is recorded. How can I help?' })), 'Sai Heating, this call is recorded. How can I help?');
  assert.equal(firstMessage(shop({})), 'Thanks for calling Maple Row Heating & Air, this is the virtual assistant. Calls are recorded so the team gets your details. I can book a visit or take a message for the team. How can I help?');
});

test('voices without the newer model are sent without a version, and multilingual shops let v2 voices auto-detect', () => {
  assert.deepEqual(chosenVoice(shop({ voiceId: 'Leah' })), { provider: 'vapi', voiceId: 'Leah' });
  assert.deepEqual(chosenVoice(shop({ voiceId: 'Emma', language: 'en-es' })), { provider: 'vapi', voiceId: 'Emma', version: 2, language: 'auto' });
  assert.equal(chosenVoice(shop({ voiceId: 'Nobody' })), null);
  assert.deepEqual(speechSettings(shop({})), {});
});

// ---- Callers
test('a returning caller is recognised by their number, with their address and upcoming visit', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    assert.deepEqual(await tool(t, c.id, 'caller_history', {}, '+15135550191'), { known: false });
    const slot = (await tool(t, c.id, 'check_availability')).slots[0];
    await tool(t, c.id, 'book_appointment', { name: 'Laura Smith', phone: '513-555-0191', address: '412 Elm St, Mason', issue: 'No heat', urgency: 'Routine', slot_start: slot.slot_start });
    const h = await tool(t, c.id, 'caller_history', {}, '+15135550191');
    assert.equal(h.known, true);
    assert.equal(h.name, 'Laura Smith');
    assert.equal(h.address, '412 Elm St, Mason');
    assert.equal(h.upcoming_visit.window, slot.label);
    assert.deepEqual(await tool(t, c.id, 'caller_history', {}, ''), { known: false }, 'hidden caller ID');
    assert.match(buildSystemPrompt(c), /RETURNING CALLERS/);
  } finally { await t.close(); }
});

test('the receptionist can text a caller the booking link', async () => {
  const t = await startApp({ env: SMS });
  try {
    const sent = [];
    t.app.locals.deps.syncFetch = async (url, opts) => { if (String(url).endsWith('/Messages.json')) sent.push(new URLSearchParams(opts.body)); return { ok: true, status: 201, json: async () => ({ sid: 'SM1' }) }; };
    const c = await liveShop(t);
    assert.deepEqual(await tool(t, c.id, 'text_booking_link', {}, '+15135550191'), { sent: true });
    assert.equal(sent[0].get('To'), '+15135550191');
    assert.match(sent[0].get('Body'), /book your visit here: https:\/\/desk\.example\.com\/b\/maple-row-heating-and-air/);
  } finally { await t.close(); }
  const n = await startApp();
  try {
    const c = await liveShop(n);
    assert.equal((await tool(n, c.id, 'text_booking_link', {}, '+15135550191')).sent, false, 'no texting set up');
  } finally { await n.close(); }
});

// ---- Owners
test('messages-only mode: no bookings by phone or online, and the greeting says so', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    await t.req('GET', `/api/owner/${c.id}${owner(t, c)}`);
    const r = await save(t, c, { bookingMode: 'messages' });
    assert.equal(r.status, 200);
    const live = await t.db.getClient(c.id);
    assert.match(firstMessage(live), /I can take a message for the team\. How can I help\?$/);
    assert.match(buildSystemPrompt(live), /TAKING MESSAGES ONLY/);
    assert.doesNotMatch(buildSystemPrompt(live), /\nBOOKING\n/);
    assert.match((await tool(t, c.id, 'check_availability')).error, /not taking bookings/);
    assert.equal((await t.req('GET', '/api/book/maple-row-heating-and-air')).status, 404, 'booking page paused too');
    await save(t, c, { bookingMode: 'book' });
    assert.ok((await tool(t, c.id, 'check_availability')).slots.length > 0);
  } finally { await t.close(); }
});

test('"Call me to test it" calls the owner from their own number, at most every two minutes', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    const url = `/api/owner/${c.id}/test-call${owner(t, c)}`;
    const r = await t.req('POST', url, { body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const [, body] = t.vapi.calls.find(([n]) => n === 'createCall');
    assert.deepEqual([body.assistantId, body.phoneNumberId, body.customer.number], [c.vapiAssistantId, c.vapiPhoneId, c.phone]);
    assert.match(body.assistantOverrides.firstMessage, /calling so you can hear me/);
    assert.equal((await t.req('POST', url, { body: {} })).status, 429);
  } finally { await t.close(); }
});

test('when the number cannot place calls, the owner is told how to test by calling in', async () => {
  const t = await startApp();
  try {
    const c = await liveShop(t);
    t.vapi.failCalls = true;
    const r = await t.req('POST', `/api/owner/${c.id}/test-call${owner(t, c)}`, { body: {} });
    assert.equal(r.status, 502);
    assert.match(r.json.error, /call \(\d{3}\) \d{3}-\d{4} from your phone/);
  } finally { await t.close(); }
});

test('the setup checklist and forwarding codes', async () => {
  const codes = forwardingCodes({ phoneNumber: '+15139824409', details: { country: 'US' } });
  assert.deepEqual(codes.groups[0].codes.map((x) => x.code), ['**61*+15139824409#', '**67*+15139824409#', '**62*+15139824409#']);
  assert.equal(codes.groups[1].carrier, 'Verizon');
  assert.equal(codes.groups[1].codes[0].code, '*715139824409');
  assert.equal(forwardingCodes({ phoneNumber: '+919876543210', details: { country: 'IN' } }).groups.length, 1, 'no Verizon outside the US');
  assert.equal(forwardingCodes({ phoneNumber: '', details: {} }), null);

  const fresh = setupSteps({ details: {} });
  assert.equal(fresh.done, 0);
  const later = setupSteps({ details: { voiceId: 'Clara', reviewUrl: 'https://g.page/x', bookingLinkShared: true } }, { calls: [{}] });
  assert.equal(later.done, 5);

  const t = await startApp();
  try {
    const c = await liveShop(t);
    const s = (await t.req('GET', `/api/owner/${c.id}${owner(t, c)}`)).json.setup;
    assert.equal(s.total, 6);
    assert.equal(s.done, 0);
    assert.ok(s.forwarding.groups.length >= 1);
    await save(t, c, { bookingLinkShared: true, agentName: 'Maya' });
    assert.equal((await t.req('GET', `/api/owner/${c.id}${owner(t, c)}`)).json.setup.done, 2);
  } finally { await t.close(); }
});
