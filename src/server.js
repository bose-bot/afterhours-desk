import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { validateSignup, validateSettings } from './validate.js';
import { notify, textSettings, smsReady } from './notify.js';
import { provisionClient, refreshNumber, updateScript, attachIndianNumber } from './provision.js';
import { buildDemo, currentDemo } from './demo.js';
import { WebsiteError } from './website.js';
import { createWebhookHandler, isAuthorized } from './webhook.js';
import { usageThisMonth, busiestToday } from './usage.js';
import { billingProvider, stripeCheckout, stripeSignatureValid, stripeEventUpdate, razorpaySubscription, razorpaySignatureValid, razorpayEventUpdate, applyBillingUpdate } from './billing.js';
import { countryOf } from './countries.js';
import { recoverCalls } from './recover.js';
import { calendarFeed } from './calendar.js';
import { registerBookingPage, ensureSlug, bookingUrl, bookingOn } from './booking.js';
import { resultsView, defaultCampaignText, campaignAudience, sendCampaign } from './growth.js';
import { setupSteps, forwardingCodes } from './setup.js';
import { practiceCalls } from './callers.js';
import { callBrief } from './brief.js';
import { addDevice, removeDevice, pushToOwner, pushReady } from './push.js';
import { readFileSync } from 'node:fs';
import { registerOwnerApp } from './ownerapp.js';
import { tradeOf } from './trades.js';
import { VOICES, TONES, PACES } from './voice.js';
import { firstMessage } from './prompt.js';
import { prettyPhone } from './phone.js';
import { trialView, withTrial, pauseForPayment, resumeIfPaused } from './trial.js';
import { ownerKey, ownerKeyValid, ownerUrl, appUrl } from './owner.js';
import { sendReport } from './report.js';
import { PROVIDERS, loadIntegration, saveIntegration, syncBooking, testConnection, jobber } from './integrations/sync.js';
import { signState, readState } from './integrations/vault.js';
import { timingSafeEqual } from 'node:crypto';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

// Simple per-IP limiter for the public sign-up form.
function rateLimiter(perHour) {
  const hits = new Map();
  return (ip) => {
    const t = Date.now(), windowStart = t - 3_600_000;
    const list = (hits.get(ip) || []).filter((x) => x > windowStart);
    if (list.length >= perHour) { hits.set(ip, list); return false; }
    list.push(t); hits.set(ip, list);
    if (hits.size > 10_000) hits.clear();
    return true;
  };
}

// Express 4 doesn't catch errors from async handlers; this passes them to the error handler.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// What the sign-up page may show: progress only, never contact details or internal ids.
function publicView(c) {
  return {
    id: c.id, business: c.business, status: c.status, phoneNumber: c.phoneNumber,
    steps: { script: Boolean(c.vapiAssistantId), number: Boolean(c.vapiPhoneId) },
  };
}

/**
 * deps: { db, vapi, mailer, config, logger, now, numberPollDelayMs }
 * Returns an Express app. app.locals.idle() resolves once background setup jobs finish (used by tests).
 */
export function createApp(deps) {
  const { db, config, logger = console } = deps;
  const app = express();
  if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);
  app.disable('x-powered-by');
  // ---- Billing webhooks: need the raw body to check the signature, so they come before the JSON parser.
  const raw = express.raw({ type: '*/*', limit: '1mb' });
  app.post('/api/billing/stripe/webhook', raw, async (req, res) => {
    const body = req.body?.toString('utf8') || '';
    if (!stripeSignatureValid(config.stripe.webhookSecret, req.get('stripe-signature'), body)) return res.status(400).json({ error: 'bad signature' });
    try { await applyBillingUpdate('stripe', stripeEventUpdate(JSON.parse(body)), deps); res.json({ received: true }); }
    catch (e) { logger.error(`[billing] stripe webhook: ${e.message}`); res.status(500).json({ error: 'failed' }); }
  });
  app.post('/api/billing/razorpay/webhook', raw, async (req, res) => {
    const body = req.body?.toString('utf8') || '';
    if (!razorpaySignatureValid(config.razorpay.webhookSecret, req.get('x-razorpay-signature'), body)) return res.status(400).json({ error: 'bad signature' });
    try { await applyBillingUpdate('razorpay', razorpayEventUpdate(JSON.parse(body)), deps); res.json({ received: true }); }
    catch (e) { logger.error(`[billing] razorpay webhook: ${e.message}`); res.status(500).json({ error: 'failed' }); }
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  const jobs = new Set();
  const runInBackground = (fn) => {
    const p = Promise.resolve().then(fn).catch((e) => logger.error(`[job] ${e.message}`)).finally(() => jobs.delete(p));
    jobs.add(p);
  };
  app.locals.idle = () => Promise.all([...jobs]);
  app.locals.deps = deps; // tests swap in fake outside APIs here

  const allowSignup = rateLimiter(config.signupsPerIpPerHour);
  const allowLookup = rateLimiter(5);

  // Uptime monitors should watch this: it fails if the database can't be reached, not just if the process is up.
  app.get('/healthz', async (_req, res) => {
    try { await db.ping(); res.json({ ok: true }); }
    catch (e) { logger.error(`[health] ${e.message}`); res.status(503).json({ ok: false, error: 'database unreachable' }); }
  });

  // ---- Lost dashboard link: we email it to the address on file. The reply never says whether the email exists.
  app.post('/api/find-dashboard', wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 120);
    const same = { ok: true, message: "If that email has a shop with us, we've sent its dashboard link. Check your inbox and spam folder." };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'Enter the email you signed up with.' });
    if (!allowLookup(req.ip)) return res.status(429).json({ error: 'Too many tries from this network. Try again in an hour.' });
    const shops = (await db.listClients()).filter((c) => c.email === email && c.status !== 'demo');
    if (shops.length) {
      const links = shops.map((c) => `${c.business}: ${ownerUrl(config, c)}`).join('\n');
      runInBackground(() => deps.mailer.send({ to: email, subject: `Your ${config.brandName} dashboard link`,
        text: `Here's your private dashboard link:\n\n${links}\n\nKeep it to yourself: anyone with the link can see your calls and bookings. If you didn't ask for this, you can ignore this email.\n\n${config.brandName}` }));
    }
    res.json(same);
  }));

  // ---- Public sign-up ----
  app.post('/api/signup', wrap(async (req, res) => {
    const body = req.body || {};
    if (body.website) return res.status(202).json({ ok: true }); // honeypot: bots fill hidden fields

    const check = validateSignup(body, { defaultAreaCode: config.vapi.defaultAreaCode, timezone: config.timezone });
    if (!check.ok) return res.status(400).json({ ok: false, errors: check.errors });
    const v = check.value;

    const existing = await db.findClientByEmail(v.email);
    if (existing && existing.status !== 'failed') {
      return res.status(409).json({ ok: false, errors: { email: 'This email already has a receptionist. Check your inbox, or reply to our email to make changes.' } });
    }
    if (!allowSignup(req.ip || 'unknown')) {
      return res.status(429).json({ ok: false, errors: { form: 'Too many sign-ups from this network. Try again in an hour.' } });
    }
    if (await db.countLiveClients() >= config.maxClients) {
      return res.status(503).json({ ok: false, errors: { form: 'We are at capacity right now. Email us and we will add you to the waitlist.' } });
    }

    const { business, contact, email, phone, ...rest } = v;
    const status = config.provisionMode === 'approval' ? 'pending_approval' : 'provisioning';
    const client = await db.createClient({ status, business, contact, email, phone, details: rest });

    if (status === 'provisioning') runInBackground(() => provisionClient(client.id, deps));
    else runInBackground(() => deps.mailer.send({
      to: config.mail.operatorEmail,
      subject: `Approve new sign-up: ${business}`,
      text: `${business} (${contact}, ${email}) signed up.\nApprove: POST ${config.publicUrl}/api/admin/clients/${client.id}/approve`,
    }));

    return res.status(202).json({ ok: true, client: publicView(client) });
  }));

  // Lets the sign-up page show the new number as soon as it exists. The id is an unguessable UUID.
  app.get('/api/signup/:id', wrap(async (req, res) => {
    const c = await db.getClient(req.params.id);
    if (!c) return res.status(404).json({ ok: false });
    return res.json({ ok: true, client: publicView(c) });
  }));

  // ---- Vapi webhook ----
  app.post('/api/vapi/webhook', wrap(createWebhookHandler(Object.assign(Object.create(deps), { runInBackground }))));
  registerBookingPage(app, Object.assign(Object.create(deps), { runInBackground }));

  // ---- Admin (Bearer ADMIN_TOKEN) ----
  const admin = express.Router();
  // The owner's ADMIN_TOKEN, or a support person's token from SUPPORT_TOKENS. Changes are logged with the name.
  const matches = (given, want) => { const a = Buffer.from(given), b = Buffer.from(want || ''); return b.length > 0 && a.length === b.length && timingSafeEqual(a, b); };
  admin.use((req, res, next) => {
    const given = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const who = matches(given, config.adminToken) ? 'owner' : (config.supportTokens || []).find((t) => matches(given, t.token))?.name;
    if (!who) return res.status(401).json({ error: 'unauthorized' });
    req.adminUser = who;
    if (req.method !== 'GET') logger.log(`[admin] ${who}: ${req.method} ${req.originalUrl}`);
    next();
  });
  admin.get('/me', (req, res) => res.json({ name: req.adminUser }));
  admin.get('/overview', wrap(async (_req, res) => {
    res.json({ busiestToday: await busiestToday(db), lines: config.vapi.concurrency });
  }));
  admin.post('/clients/:id/attach-number', wrap(async (req, res) => {
    try { res.json({ client: await attachIndianNumber(req.params.id, req.body?.number, deps) }); }
    catch (e) { res.status(e.status || 502).json({ error: e.message }); }
  }));
  const usageOf = (c) => usageThisMonth(db, c, { now: (deps.now || (() => new Date()))(), timezone: config.timezone, includedMinutes: config.includedMinutes });
  admin.get('/clients', wrap(async (_req, res) => {
    const clients = (await db.listClients()).filter((c) => c.status !== 'demo');
    res.json({ clients: await Promise.all(clients.map(async (c) => ({ ...c, usage: await usageOf(c), trial: trialView(c, config) }))) });
  }));
  // Free month controls: more days, mark paid by invoice, pause, resume.
  const oneClient = async (req, res) => { const c = await db.getClient(req.params.id); if (!c) res.status(404).json({ error: 'No client with that id.' }); return c; };
  admin.post('/clients/:id/extend-trial', wrap(async (req, res) => {
    let c = await oneClient(req, res); if (!c) return;
    const days = Math.min(365, Math.max(1, Number(req.body?.days) || 14));
    const base = withTrial(c.details, config).trial || { startedAt: new Date().toISOString(), endsAt: new Date().toISOString() };
    const from = Math.max(Date.now(), new Date(base.endsAt).getTime());
    c = await db.updateClient(c.id, { details: { ...c.details, trial: { ...base, endsAt: new Date(from + days * 86_400_000).toISOString() } } });
    c = await resumeIfPaused(c, deps);
    res.json({ client: { ...c, trial: trialView(c, config) } });
  }));
  admin.post('/clients/:id/mark-paid', wrap(async (req, res) => {
    let c = await oneClient(req, res); if (!c) return;
    const paid = req.body?.paid !== false;
    c = await db.updateClient(c.id, { details: { ...c.details, billing: { ...(c.details.billing || {}), manual: paid, updatedAt: new Date().toISOString() } } });
    if (paid) c = await resumeIfPaused(c, deps);
    res.json({ client: { ...c, trial: trialView(c, config) } });
  }));
  admin.post('/clients/:id/pause', wrap(async (req, res) => {
    const c = await oneClient(req, res); if (!c) return;
    if (c.status !== 'active') return res.status(409).json({ error: 'Only a live receptionist can be paused.' });
    if (c.vapiPhoneId) await deps.vapi.updatePhoneNumber(c.vapiPhoneId, { assistantId: null });
    res.json({ client: await db.updateClient(c.id, { status: 'paused', details: { ...c.details, pausedFor: 'operator', pausedAt: new Date().toISOString() } }) });
  }));
  admin.post('/clients/:id/resume', wrap(async (req, res) => {
    const c = await oneClient(req, res); if (!c) return;
    if (c.status !== 'paused') return res.status(409).json({ error: 'This receptionist is not paused.' });
    res.json({ client: await resumeIfPaused(c, deps, { force: true }) });
  }));
  // Sends the morning report right now, covering the last 24 hours, even if nothing came in.
  // Deletes a shop for good: its number and receptionist at Vapi, then everything stored here about it
  // and its callers. The body must repeat the business name, so it can't happen by accident.
  admin.delete('/clients/:id', wrap(async (req, res) => {
    const c = await oneClient(req, res); if (!c) return;
    if (String(req.body?.confirm || '').trim().toLowerCase() !== c.business.trim().toLowerCase()) return res.status(400).json({ error: `Type the business name, "${c.business}", to confirm.` });
    const problems = [];
    if (c.vapiPhoneId) { try { await deps.vapi.deletePhoneNumber(c.vapiPhoneId); } catch (e) { problems.push(`number: ${e.message}`); } }
    if (c.vapiAssistantId) { try { await deps.vapi.deleteAssistant(c.vapiAssistantId); } catch (e) { problems.push(`assistant: ${e.message}`); } }
    await db.deleteClient(c.id);
    logger.log?.(`[admin] ${req.adminName || 'admin'} deleted ${c.business} (${c.id})`);
    res.json({ ok: true, problems });
  }));
  admin.post('/clients/:id/send-report', wrap(async (req, res) => {
    const c = await db.getClient(req.params.id);
    if (!c) return res.status(404).json({ error: 'No client with that id.' });
    if (c.status !== 'active') return res.status(409).json({ error: 'Reports are only sent for live shops.' });
    const r = await sendReport(c, deps, { since: new Date(Date.now() - 24 * 3_600_000).toISOString(), force: true });
    res.json({ ok: true, ...r });
  }));
  admin.post('/recover-calls', async (_req, res) => {
    try { res.json({ ok: true, ...(await recoverCalls(deps)) }); }
    catch (e) { logger.error(`[recover] ${e.message}`); res.status(502).json({ error: e.message }); }
  });
  admin.get('/demo', wrap(async (_req, res) => res.json({ demo: await currentDemo(deps) })));
  admin.post('/demo', async (req, res) => {
    try {
      res.json({ ok: true, demo: await buildDemo(req.body || {}, deps) });
    } catch (e) {
      if (e instanceof WebsiteError || e.status === 400) return res.status(400).json({ error: e.message });
      logger.error(`[demo] ${e.message}`);
      res.status(502).json({ error: e.message });
    }
  });
  admin.get('/clients/:id', wrap(async (req, res) => {
    const c = await db.getClient(req.params.id);
    if (!c) return res.status(404).json({ error: 'not found' });
    const integ = await db.getIntegration(c.id);
    res.json({ client: c, trial: trialView(c, config), usage: await usageOf(c), ownerUrl: c.status === 'demo' ? '' : ownerUrl(config, c),
      integration: integ ? { name: PROVIDERS[integ.provider], account: integ.account_name } : null,
      bookings: await db.listBookings(c.id), calls: await db.listCalls(c.id) });
  }));
  const startSetup = (allowed) => wrap(async (req, res) => {
    const c = await db.getClient(req.params.id);
    if (!c) return res.status(404).json({ error: 'not found' });
    if (!allowed.includes(c.status)) return res.status(409).json({ error: `Client is ${c.status}.` });
    await db.updateClient(c.id, { status: 'provisioning' });
    runInBackground(() => provisionClient(c.id, deps));
    res.status(202).json({ ok: true });
  });
  admin.post('/clients/:id/approve', startSetup(['pending_approval']));
  admin.post('/clients/:id/retry', startSetup(['failed']));
  admin.post('/clients/:id/update-script', async (req, res) => {
    try {
      const { client, updated } = await updateScript(req.params.id, deps);
      if (!client) return res.status(404).json({ error: 'not found' });
      if (!updated) return res.status(409).json({ error: 'This shop has no receptionist yet. Approve or retry its setup first.' });
      res.json({ ok: true });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });
  admin.post('/clients/:id/refresh-number', async (req, res) => {
    try { res.json({ client: await refreshNumber(req.params.id, deps) }); }
    catch (e) { res.status(502).json({ error: e.message }); }
  });
  app.use('/api/admin', admin);

  // ---- Shop owner dashboard: /my/<client id>?key=<private key>. Anyone without the key gets a plain 404.
  const ownerGate = wrap(async (req, res, next) => {
    const c = ownerKeyValid(config, req.params.id, String(req.query.key || req.get('x-owner-key') || '')) ? await db.getClient(req.params.id) : null;
    if (!c || c.status === 'demo') return res.status(404).json({ error: 'This dashboard link is not valid. Use the link from your latest email.' });
    req.client = c; next();
  });
  // The owner app: the dashboard page, with its own install manifest (name, icon, start page with the key).
  const myHtml = readFileSync(join(PUBLIC_DIR, 'my.html'), 'utf8');
  const attr = (v) => String(v).replace(/[&"<>]/g, (ch) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[ch]));
  app.get('/my/:id', (req, res) => {
    res.set({ 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' });
    const key = String(req.query.key || '');
    const link = ownerKeyValid(config, req.params.id, key)
      ? `<link rel="manifest" href="/my/${attr(encodeURIComponent(req.params.id))}/manifest.webmanifest?key=${attr(encodeURIComponent(key))}">` : '';
    res.type('html').send(myHtml.replace('</head>', `${link}\n<link rel="apple-touch-icon" href="/app/icon-192.png">\n<meta name="apple-mobile-web-app-capable" content="yes">\n<meta name="mobile-web-app-capable" content="yes">\n<meta name="apple-mobile-web-app-title" content="AfterHours">\n</head>`));
  });
  // The owner app itself: same key, app screens (Today, Inbox, Calendar, Customers, More).
  const appHtml = readFileSync(join(PUBLIC_DIR, 'app.html'), 'utf8');
  app.get('/a/:id', (req, res) => {
    res.set({ 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' });
    const key = String(req.query.key || '');
    const link = ownerKeyValid(config, req.params.id, key)
      ? `<link rel="manifest" href="/my/${attr(encodeURIComponent(req.params.id))}/manifest.webmanifest?key=${attr(encodeURIComponent(key))}">` : '';
    res.type('html').send(appHtml.replace('</head>', `${link}\n</head>`));
  });
  app.get('/my/:id/manifest.webmanifest', ownerGate, (req, res) => {
    const c = req.client, start = `/a/${encodeURIComponent(c.id)}?key=${encodeURIComponent(String(req.query.key))}`;
    res.set('Cache-Control', 'no-store').type('application/manifest+json').send(JSON.stringify({
      name: `${c.business} · AfterHours`, short_name: c.business.length <= 12 ? c.business : 'AfterHours', id: `/my/${c.id}`,
      description: 'Calls, bookings and messages from your AI receptionist.', start_url: start, scope: '/', display: 'standalone',
      background_color: '#0D1621', theme_color: '#0D1621',
      icons: [{ src: '/app/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/app/icon-512.png', sizes: '512x512', type: 'image/png' }, { src: '/app/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }],
    }));
  });
  // Phone notifications: the app registers each device; the owner can send themselves a test.
  app.post('/api/owner/:id/push', ownerGate, wrap(async (req, res) => {
    if (!pushReady(config)) return res.status(501).json({ error: 'Notifications are not set up on this server yet.' });
    const r = await addDevice(db, req.client, req.body?.subscription, req.body?.label);
    if (!r.ok) return res.status(400).json({ error: r.error });
    await pushToOwner(deps, r.client, { title: '✅ Notifications are on', body: `You'll get a pop-up after every call to ${r.client.business}.`, tag: 'welcome' });
    res.json({ ok: true, devices: r.devices });
  }));
  app.delete('/api/owner/:id/push', ownerGate, wrap(async (req, res) => {
    const c = await removeDevice(db, req.client, String(req.body?.endpoint || ''));
    res.json({ ok: true, devices: (c.details.pushSubs || []).length });
  }));
  app.get('/api/owner/:id', ownerGate, wrap(async (req, res) => {
    const c = req.client.status === 'active' ? await ensureSlug(db, req.client) : req.client, cutoff = Date.now() - 45 * 86_400_000;
    const recent = (row) => Date.parse(row.created_at) >= cutoff;
    const all = await db.listBookings(c.id);
    const items = all.filter((b) => recent(b) || (b.kind === 'booking' && Date.parse(b.slot_start) >= Date.now()));
    // The calendar reaches further back: every visit from the last 6 months onward.
    const calSince = Date.now() - 183 * 86_400_000;
    const calendar = all.filter((b) => b.kind === 'booking' && Date.parse(b.slot_start) >= calSince && !items.includes(b));
    const calls = (await db.listCalls(c.id)).filter(recent).slice(0, 100).map((k) => ({
      id: k.id, caller_phone: k.caller_phone, summary: k.summary, transcript: (k.transcript || '').slice(0, 20_000),
      duration_s: k.duration_s, created_at: k.created_at, late: k.source === 'recovered', recording: k.recording_url || null,
      brief: callBrief({ items: all.filter((b) => b.call_id === k.id), summary: k.summary, callerPhone: k.caller_phone, durationS: k.duration_s }),
    }));
    res.set('Cache-Control', 'no-store');
    res.json({
      shop: { business: c.business, contact: c.contact, phoneNumber: c.phoneNumber, status: c.status, timezone: c.details?.schedule?.timezone || config.timezone,
        country: countryOf(c).code, locale: countryOf(c).locale },
      billing: { provider: billingProvider(config, c), status: c.details?.billing?.manual ? 'active' : (c.details?.billing?.status || null) },
      trial: trialView(c, config),
      usage: await usageOf(c),
      items: items.map(({ id, kind, slot_start, slot_label, caller_name, caller_phone, address, issue, urgency, created_at, done_at, sync_status, sync_error, review_sent_at }) => ({ id, kind, slot_start, slot_label, caller_name, caller_phone, address, issue, urgency, created_at, done_at, sync_status, sync_error, review_sent_at })),
      calls,
      settings: settingsView(c),
      bookingPage: { url: bookingUrl(config, c), on: bookingOn(c) },
      results: resultsView(c, await db.listCalls(c.id), all),
      setup: { ...setupSteps(c, { calls: await db.listCalls(c.id), bookings: all }), forwarding: forwardingCodes(c) },
      practice: practiceCalls(tradeOf(c, countryOf(c))),
      app: { pushKey: pushReady(config) ? config.push.publicKey : '', devices: (c.details?.pushSubs || []).length },
      calendar: calendar.map(({ id, kind, slot_start, slot_label, caller_name, caller_phone, address, issue, urgency, created_at, done_at }) => ({ id, kind, slot_start, slot_label, caller_name, caller_phone, address, issue, urgency, created_at, done_at })),
      windowHours: c.details?.schedule?.windowHours || 2,
      calendarFeed: `${config.publicUrl || ''}/api/owner/${encodeURIComponent(c.id)}/calendar.ics?key=${encodeURIComponent(ownerKey(config, c.id))}`,
      integration: await integrationView(c.id),
    });
  }));
  // ---- Settings the owner changes themselves. Saving updates the live receptionist straight away.
  function settingsView(c) {
    const d = c.details || {}, s = d.schedule || {}, C = countryOf(c);
    const daysKey = Object.entries({ 'mon-fri': [1, 2, 3, 4, 5], 'mon-sat': [1, 2, 3, 4, 5, 6], 'every-day': [0, 1, 2, 3, 4, 5, 6], 'sun-thu': [0, 1, 2, 3, 4], 'sat-thu': [0, 1, 2, 3, 4, 6] })
      .find(([, v]) => JSON.stringify(v) === JSON.stringify(s.days))?.[0] || 'mon-fri';
    return {
      trade: d.trade || 'hvac', businessType: d.businessType || '', area: d.area || '', services: d.services || '', fee: d.fee || '', afterfee: d.afterfee || '', notes: d.notes || '',
      office: d.office || '', oncall: d.oncall || '', gasline: d.gasline || '', workDays: daysKey, dayStart: s.start || '08:00', dayEnd: s.end || '17:00',
      capacity: s.capacity || 1, windowHours: s.windowHours || 2, closed: s.closed || [],
      ...textSettings(c), smsAlerts: textSettings(c).alerts, textCallers: textSettings(c).confirmCallers, smsAvailable: smsReady(config),
      onlineBooking: d.onlineBooking !== false, quoteFollowUp: d.quoteFollowUp !== false, avgJob: d.avgJob || '',
      voiceId: d.voiceId || '', agentName: d.agentName || '', tone: d.tone || '', pace: d.pace || 'normal', greeting: d.greeting || '', quietLine: Boolean(d.quietLine),
      bookingMode: d.bookingMode || 'book', greetingPreview: firstMessage(c), bookingLinkShared: Boolean(d.bookingLinkShared),
      voices: VOICES.map(({ id, label, desc }) => ({ id, label, desc })), tones: TONES, paces: PACES,
      language: d.language || '', languages: C.languages.map((l) => ({ code: l.code, label: l.label })), country: C.code,
    };
  }
  app.post('/api/owner/:id/settings', ownerGate, wrap(async (req, res) => {
    const check = validateSettings(req.body, req.client);
    if (!check.ok) return res.status(400).json({ errors: check.errors });
    const c = await db.updateClient(req.client.id, { details: { ...req.client.details, ...check.value } });
    let live = false;
    try { live = (await updateScript(c.id, deps)).updated; }
    catch (e) { logger.error(`[settings] script update for ${c.business}: ${e.message}`); return res.status(502).json({ error: 'Saved, but the receptionist could not be updated right now. Try saving again in a minute.', settings: settingsView(c) }); }
    res.json({ ok: true, live, settings: settingsView(c) });
  }));
  // The owner asks to close their account and delete their data. You get an email and do it from the admin page.
  app.post('/api/owner/:id/close', ownerGate, wrap(async (req, res) => {
    const c = req.client;
    if (!c.details?.closeRequestedAt) await db.updateClient(c.id, { details: { ...c.details, closeRequestedAt: new Date().toISOString() } });
    if (config.mail.operatorEmail) {
      deps.mailer.send({ to: config.mail.operatorEmail, subject: `Close account and delete data: ${c.business}`,
        text: `${c.business} (${c.email}) asked to close their account and delete their data.${req.body?.reason ? `\n\nReason: ${String(req.body.reason).slice(0, 500)}` : ''}\n\nOn the admin page, open the shop and use Delete shop. Then cancel any subscription in Stripe or Razorpay.` }).catch(() => {});
    }
    deps.mailer.send({ to: c.email, subject: 'We got your request to close your account', text: `Hi ${c.contact},\n\nWe got your request to close your ${config.brandName} account for ${c.business} and delete its data. We'll confirm by email once it's done, usually within 2 business days. Until then, your receptionist keeps answering.\n\n${config.brandName}` }).catch(() => {});
    res.json({ ok: true });
  }));
  // "Call me to test it": the receptionist calls the owner, so they hear the voice and script.
  // Free Vapi numbers can't place calls; then we say how to test by calling in.
  app.post('/api/owner/:id/test-call', ownerGate, wrap(async (req, res) => {
    const c = req.client;
    if (c.status !== 'active' || !c.vapiAssistantId || !c.vapiPhoneId) return res.status(409).json({ error: 'Your receptionist is not live yet.' });
    const to = c.details?.alertPhone || c.phone;
    const last = c.details?.testCallAt ? Date.parse(c.details.testCallAt) : 0;
    if (Date.now() - last < 2 * 60_000) return res.status(429).json({ error: 'A test call was just placed. Try again in two minutes.' });
    await db.updateClient(c.id, { details: { ...c.details, testCallAt: new Date().toISOString() } });
    try {
      await deps.vapi.createCall({ assistantId: c.vapiAssistantId, phoneNumberId: c.vapiPhoneId, customer: { number: to },
        assistantOverrides: { firstMessage: `Hi ${c.contact}, this is your receptionist for ${c.business}, calling so you can hear me. Pretend you're a customer: tell me what's wrong, and I'll book you in. Go ahead.` } });
      res.json({ ok: true, to: prettyPhone(to) });
    } catch (e) {
      logger.error(`[test-call] ${c.business}: ${e.message}`);
      res.status(502).json({ error: `We couldn't place the call from your number. To hear your receptionist, call ${prettyPhone(c.phoneNumber)} from your phone.` });
    }
  }));
  // Tune-up campaign: a text to past customers with the booking link. Preview first, then send.
  app.get('/api/owner/:id/campaign', ownerGate, wrap(async (req, res) => {
    const c = await ensureSlug(db, req.client);
    res.json({ audience: (await campaignAudience(db, c)).length, text: defaultCampaignText(config, c), smsAvailable: smsReady(config) });
  }));
  app.post('/api/owner/:id/campaign', ownerGate, wrap(async (req, res) => {
    const c = await ensureSlug(db, req.client);
    const message = String(req.body?.message || '').trim();
    if (message.length < 20 || message.length > 480) return res.status(400).json({ error: 'Keep the message between 20 and 480 characters.' });
    if (!/stop/i.test(message)) return res.status(400).json({ error: 'Include "Reply STOP to opt out" so customers can unsubscribe.' });
    if (!smsReady(config)) return res.status(501).json({ error: 'Text messages are not set up on this server yet.' });
    const total = (await campaignAudience(db, c)).length;
    if (!total) return res.status(409).json({ error: 'No past customers to text right now. Everyone was texted in the last 90 days, or nobody has booked yet.' });
    runInBackground(async () => { const r = await sendCampaign(deps, c, message); logger.log?.(`[campaign] ${c.business}: ${r.sent}/${r.total}`); });
    res.json({ ok: true, total: Math.min(total, 500) });
  }));
  // Text the customer a review link after a finished visit (once).
  app.post('/api/owner/:id/items/:itemId/review', ownerGate, wrap(async (req, res) => {
    const b = await db.getBooking(req.client.id, req.params.itemId);
    if (!b || b.kind !== 'booking') return res.status(404).json({ error: 'That visit was not found.' });
    if (!textSettings(req.client).reviewUrl) return res.status(409).json({ error: 'Add your review link in Settings first.' });
    if (!smsReady(config)) return res.status(501).json({ error: 'Text messages are not set up on this server yet.' });
    if (b.review_sent_at) return res.status(409).json({ error: 'A review request was already sent to this customer.' });
    if (!(await notify(deps, req.client, 'review', { booking: b }))) return res.status(502).json({ error: "The text didn't go through. Check the customer's number." });
    await db.markReviewSent(req.client.id, b.id);
    res.json({ ok: true });
  }));
  // The visits as a calendar feed, for Google Calendar, Apple Calendar or Outlook. Signed like the dashboard.
  app.get('/api/owner/:id/calendar.ics', ownerGate, wrap(async (req, res) => {
    const ics = calendarFeed(req.client, await db.listBookings(req.client.id), { brand: config.brandName, pretty: prettyPhone });
    res.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': 'inline; filename="visits.ics"', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    res.send(ics);
  }));

  // ---- Jobber / Housecall Pro: the owner connects their scheduling tool; new bookings are copied into it.
  async function integrationView(clientId) {
    const row = await db.getIntegration(clientId);
    return {
      connected: row ? { provider: row.provider, name: PROVIDERS[row.provider], account: row.account_name, since: row.created_at } : null,
      jobberAvailable: Boolean(config.jobber.clientId && config.jobber.clientSecret),
    };
  }
  const backToDashboard = (clientId, extra) => {
    const url = ownerUrl(config, { id: clientId });
    return url ? `${url}&${new URLSearchParams(extra)}` : '/';
  };

  app.get('/api/owner/:id/integrations/jobber/start', ownerGate, (req, res) => {
    if (!config.jobber.clientId || !config.jobber.clientSecret) return res.status(501).json({ error: 'Jobber connections are not set up on this server yet.' });
    res.redirect(jobber.authorizeUrl(config, signState(config, req.client.id)));
  });
  app.get('/api/integrations/jobber/callback', async (req, res) => {
    const st = readState(config, req.query.state);
    if (!st) return res.status(400).send('This Jobber sign-in link expired. Go back to your dashboard and press Connect Jobber again.');
    if (req.query.error || !req.query.code) return res.redirect(backToDashboard(st.clientId, { connect_error: 'Jobber access was not granted.' }));
    try {
      const fetchImpl = deps.syncFetch || globalThis.fetch;
      const tokens = await jobber.exchangeCode(config, String(req.query.code), fetchImpl);
      const account = await testConnection(deps, 'jobber', tokens);
      await saveIntegration(deps, st.clientId, 'jobber', tokens, account);
      res.redirect(backToDashboard(st.clientId, { connected: 'jobber' }));
    } catch (e) {
      logger.error(`[jobber] connect failed: ${e.message}`);
      res.redirect(backToDashboard(st.clientId, { connect_error: e.message.slice(0, 200) }));
    }
  });
  app.post('/api/owner/:id/integrations/housecall', ownerGate, wrap(async (req, res) => {
    const apiKey = String(req.body?.apiKey || '').trim();
    if (apiKey.length < 10 || apiKey.length > 300) return res.status(400).json({ error: 'Paste the full API key from Housecall Pro.' });
    let account;
    try { account = await testConnection(deps, 'housecall', { apiKey }); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    await saveIntegration(deps, req.client.id, 'housecall', { apiKey }, account);
    res.json({ ok: true, integration: await integrationView(req.client.id) });
  }));
  app.delete('/api/owner/:id/integrations', ownerGate, wrap(async (req, res) => {
    await db.deleteIntegration(req.client.id);
    res.json({ ok: true, integration: await integrationView(req.client.id) });
  }));
  // Start a subscription: Stripe Checkout for US shops, a Razorpay subscription link for Indian shops.
  app.post('/api/owner/:id/billing/checkout', ownerGate, wrap(async (req, res) => {
    const c = req.client, provider = billingProvider(config, c), fetchImpl = deps.syncFetch || globalThis.fetch;
    if (!provider) return res.status(501).json({ error: 'Online payment is not set up yet. We will send you an invoice.' });
    const back = ownerUrl(config, c);
    try {
      if (provider === 'stripe') return res.json({ url: await stripeCheckout(config, c, { successUrl: `${back}&billing=done`, cancelUrl: back, fetchImpl }) });
      const r = await razorpaySubscription(config, c, { fetchImpl });
      await db.updateClient(c.id, { details: { ...c.details, billing: { ...(c.details.billing || {}), provider: 'razorpay', status: 'pending', subscriptionId: r.subscriptionId } } });
      return res.json({ url: r.url });
    } catch (e) { logger.error(`[billing] checkout: ${e.message}`); return res.status(502).json({ error: e.message }); }
  }));
  app.post('/api/owner/:id/items/:itemId/sync', ownerGate, wrap(async (req, res) => {
    if (!(await loadIntegration(deps, req.client.id))) return res.status(409).json({ error: 'Connect Jobber or Housecall Pro first.' });
    const b = await db.getBooking(req.client.id, req.params.itemId);
    if (!b || b.kind !== 'booking') return res.status(404).json({ error: 'That booking was not found.' });
    res.json(await syncBooking(deps, req.client, b.id));
  }));
  app.post('/api/owner/:id/items/:itemId', ownerGate, wrap(async (req, res) => {
    const ok = await db.setBookingDone(req.client.id, req.params.itemId, req.body?.done !== false);
    if (!ok) return res.status(404).json({ error: 'That booking or message was not found.' });
    res.json({ ok: true });
  }));

  registerOwnerApp(app, Object.assign(Object.create(deps), { runInBackground }), { ownerGate, wrap });

  app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    logger.error(`[http] ${err.message}`);
    res.status(err.status || 500).json({ ok: false, errors: { form: 'Something went wrong on our side. Try again.' } });
  });

  return app;
}

export { isAuthorized };
