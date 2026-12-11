// Phone notifications for owners who installed the app (Web Push). Each shop keeps up to 10 devices.
// A device that has been uninstalled (404/410 from the push service) is forgotten automatically.
import webpush from 'web-push';
import { ownerUrl } from './owner.js';

export const pushReady = (config) => Boolean(config.push?.publicKey && config.push?.privateKey);

const validSub = (s) => s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000
  && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';

export async function addDevice(db, client, sub, label = '') {
  if (!validSub(sub)) return { ok: false, error: 'That device could not be registered for notifications.' };
  const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh.slice(0, 200), auth: sub.keys.auth.slice(0, 100) }, label: String(label).slice(0, 60), addedAt: new Date().toISOString() };
  const others = (client.details?.pushSubs || []).filter((s) => s.endpoint !== clean.endpoint);
  const c = await db.updateClient(client.id, { details: { ...client.details, pushSubs: [...others, clean].slice(-10) } });
  return { ok: true, client: c, devices: c.details.pushSubs.length };
}

export async function removeDevice(db, client, endpoint) {
  const list = (client.details?.pushSubs || []).filter((s) => s.endpoint !== endpoint);
  return db.updateClient(client.id, { details: { ...client.details, pushSubs: list } });
}

/** Sends one notification to every device of the shop. Never throws. */
export async function pushToOwner(deps, client, { title, body, tag, path = '' }) {
  const { config, db, logger = console } = deps;
  const subs = client.details?.pushSubs || [];
  if (!subs.length || !pushReady(config)) return 0;
  const send = deps.pushImpl || ((sub, payload, opts) => webpush.sendNotification(sub, payload, opts));
  const url = `${ownerUrl(config, client)}${path}`;
  const payload = JSON.stringify({ title: String(title).slice(0, 80), body: String(body).slice(0, 180), tag: tag || 'call', url });
  const opts = { TTL: 6 * 3600, urgency: /Emergency|🚨/.test(title) ? 'high' : 'normal', vapidDetails: { subject: config.push.subject, publicKey: config.push.publicKey, privateKey: config.push.privateKey } };
  let sent = 0; const gone = [];
  await Promise.all(subs.map(async (s) => {
    try { await send({ endpoint: s.endpoint, keys: s.keys }, payload, opts); sent++; }
    catch (e) { if (e?.statusCode === 404 || e?.statusCode === 410) gone.push(s.endpoint); else logger.error(`[push] ${client.business}: ${e?.message || e}`); }
  }));
  if (gone.length) {
    try { const fresh = await db.getClient(client.id); await db.updateClient(client.id, { details: { ...fresh.details, pushSubs: (fresh.details.pushSubs || []).filter((s) => !gone.includes(s.endpoint)) } }); } catch { /* ignore */ }
  }
  return sent;
}
