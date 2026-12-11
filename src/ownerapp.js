// What the owner app needs beyond the dashboard data: customers (everyone who ever called or booked,
// with their history and the owner's notes), open times, and jobs the owner adds, moves or cancels.
import { openSlots } from './scheduling.js';
import { countryOf } from './countries.js';
import { normalizePhone, prettyPhone } from './phone.js';
import { syncBooking } from './integrations/sync.js';
import { smsReady } from './notify.js';
import { createTwilio } from './twilio.js';

const str = (v, n = 300) => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim().slice(0, n);

/** Everyone who called or booked, newest first, merged by phone number. */
export function customersOf(client, bookings, calls) {
  const cc = countryOf(client).code, map = new Map(), notes = client.details?.customerNotes || {};
  const get = (raw) => {
    const phone = normalizePhone(raw, cc);
    if (!phone) return null;
    if (!map.has(phone)) map.set(phone, { phone, pretty: prettyPhone(phone), name: '', address: '', visits: 0, upcoming: null, messages: 0, calls: 0, last: '', history: [] });
    return map.get(phone);
  };
  for (const b of bookings) {
    const c = get(b.caller_phone); if (!c) continue;
    if (!c.name && b.caller_name) c.name = b.caller_name;
    if (!c.address && b.address) c.address = b.address;
    if (b.kind === 'booking') {
      c.visits++;
      if (Date.parse(b.slot_start) >= Date.now() && (!c.upcoming || b.slot_start < c.upcoming.slot_start)) c.upcoming = { id: b.id, slot_start: b.slot_start, slot_label: b.slot_label };
    } else c.messages++;
    if (b.created_at > c.last) c.last = b.created_at;
    c.history.push({ type: b.kind, id: b.id, at: b.kind === 'booking' ? b.slot_start : b.created_at, label: b.slot_label || '', issue: b.issue || '', urgency: b.urgency || '', done: Boolean(b.done_at) });
  }
  for (const k of calls) {
    const c = get(k.caller_phone); if (!c) continue;
    c.calls++;
    if (k.created_at > c.last) c.last = k.created_at;
    c.history.push({ type: 'call', id: k.id, at: k.created_at, summary: String(k.summary || '').slice(0, 300), duration: k.duration_s || 0 });
  }
  return [...map.values()].map((c) => ({ ...c, note: notes[c.phone] || '', history: c.history.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 40) }))
    .sort((a, b) => String(b.last).localeCompare(String(a.last)));
}

async function textCustomer(deps, client, phone, body) {
  const { config, logger = console } = deps;
  if (!smsReady(config) || !phone) return false;
  try {
    await createTwilio({ ...config.twilio, fetchImpl: deps.syncFetch || globalThis.fetch }).sendSms({ to: phone, body, from: config.sms.from, messagingServiceSid: config.sms.messagingServiceSid });
    return true;
  } catch (e) { logger.error(`[app] text: ${e.message}`); return false; }
}

export function registerOwnerApp(app, deps, { ownerGate, wrap }) {
  const { db } = deps;
  const now = () => (deps.now ? deps.now() : new Date());
  const later = (fn) => (deps.runInBackground ? deps.runInBackground(fn) : fn().catch(() => {}));
  const slotsFor = async (c, extraFree = null) => {
    const booked = await db.bookedSlotStarts(c.id);
    if (extraFree) booked.set(extraFree, Math.max(0, (booked.get(extraFree) || 1) - 1));
    return openSlots(c.details.schedule, { now: now(), booked, daysAhead: 21, limit: 120, leadMinutes: 0 });
  };

  app.get('/api/owner/:id/customers', ownerGate, wrap(async (req, res) => {
    const q = str(req.query.q, 60).toLowerCase();
    let list = customersOf(req.client, await db.listBookings(req.client.id), await db.listCalls(req.client.id));
    if (q) list = list.filter((c) => [c.name, c.phone, c.pretty, c.address, c.note].some((v) => String(v).toLowerCase().includes(q)));
    res.set('Cache-Control', 'no-store').json({ customers: list.slice(0, 300), total: list.length, canText: smsReady(deps.config) });
  }));

  app.post('/api/owner/:id/customers/note', ownerGate, wrap(async (req, res) => {
    const phone = normalizePhone(str(req.body?.phone, 40), countryOf(req.client).code);
    if (!phone) return res.status(400).json({ error: 'That phone number is not valid.' });
    const notes = { ...(req.client.details?.customerNotes || {}) };
    const note = str(req.body?.note, 1000);
    if (note) notes[phone] = note; else delete notes[phone];
    if (Object.keys(notes).length > 2000) return res.status(409).json({ error: 'Too many notes. Remove some old ones first.' });
    await db.updateClient(req.client.id, { details: { ...req.client.details, customerNotes: notes } });
    res.json({ ok: true, note });
  }));

  app.get('/api/owner/:id/slots', ownerGate, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store').json({ slots: await slotsFor(req.client, str(req.query.free, 40) || null) });
  }));

  // A job the owner took themselves (a walk-in, a call they answered): same calendar, same sync.
  app.post('/api/owner/:id/bookings', ownerGate, wrap(async (req, res) => {
    const c = req.client, b = req.body || {}, cc = countryOf(c).code, errors = {};
    const name = str(b.name, 120), phone = normalizePhone(str(b.phone, 40), cc), address = str(b.address, 300), issue = str(b.issue, 500);
    if (name.length < 2) errors.name = 'Enter the customer\'s name.';
    if (!phone) errors.phone = 'Enter a phone number.';
    if (!issue) errors.issue = 'What is the job?';
    if (Object.keys(errors).length) return res.status(400).json({ errors });
    const slot = (await slotsFor(c)).find((s) => s.slot_start === str(b.slot_start, 40));
    if (!slot) return res.status(409).json({ error: 'That time is no longer free. Pick another.' });
    const saved = await db.addBooking({ clientId: c.id, kind: 'booking', slotStart: slot.slot_start, slotLabel: slot.label, callerName: name, callerPhone: phone, address, issue, urgency: 'Routine', callId: null, capacity: c.details.schedule.capacity });
    if (!saved) return res.status(409).json({ error: 'That time was just taken. Pick another.' });
    later(() => syncBooking(deps, c, saved.id));
    const texted = b.textCustomer ? await textCustomer(deps, c, phone, `${c.business}: you're booked for ${slot.label}. We'll call when we're on the way.`) : false;
    res.json({ ok: true, id: saved.id, window: slot.label, texted });
  }));

  app.post('/api/owner/:id/items/:itemId/move', ownerGate, wrap(async (req, res) => {
    const c = req.client, old = await db.getBooking(c.id, req.params.itemId);
    if (!old || old.kind !== 'booking' || old.canceled_at) return res.status(404).json({ error: 'That visit was not found.' });
    const slot = (await slotsFor(c, old.slot_start)).find((s) => s.slot_start === str(req.body?.slot_start, 40));
    if (!slot) return res.status(409).json({ error: 'That time is no longer free. Pick another.' });
    if (slot.slot_start === old.slot_start) return res.json({ ok: true, id: old.id, window: slot.label });
    const saved = await db.addBooking({ clientId: c.id, kind: 'booking', slotStart: slot.slot_start, slotLabel: slot.label, callerName: old.caller_name, callerPhone: old.caller_phone, address: old.address, issue: old.issue, urgency: old.urgency, callId: old.call_id, capacity: c.details.schedule.capacity });
    if (!saved) return res.status(409).json({ error: 'That time was just taken. Pick another.' });
    await db.cancelBooking(c.id, old.id);
    later(() => syncBooking(deps, c, saved.id));
    const texted = req.body?.textCustomer ? await textCustomer(deps, c, normalizePhone(old.caller_phone, countryOf(c).code), `${c.business}: your visit has moved to ${slot.label}. Questions? Call ${prettyPhone(c.phoneNumber) || 'us'}.`) : false;
    res.json({ ok: true, id: saved.id, window: slot.label, texted });
  }));

  app.post('/api/owner/:id/items/:itemId/cancel', ownerGate, wrap(async (req, res) => {
    const c = req.client, old = await db.getBooking(c.id, req.params.itemId);
    if (!old || old.kind !== 'booking' || old.canceled_at) return res.status(404).json({ error: 'That visit was not found.' });
    await db.cancelBooking(c.id, old.id);
    const texted = req.body?.textCustomer ? await textCustomer(deps, c, normalizePhone(old.caller_phone, countryOf(c).code), `${c.business}: your visit on ${old.slot_label} has been cancelled. Call ${prettyPhone(c.phoneNumber) || 'us'} to rebook.`) : false;
    res.json({ ok: true, texted });
  }));
}
