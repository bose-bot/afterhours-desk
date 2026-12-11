// Fills in WEBHOOK_SECRET and ADMIN_TOKEN when they aren't set, so a fresh deploy needs no manual secrets.
// Generated values are stored in the database and stay the same across restarts.
import { randomBytes } from 'node:crypto';
import webpush from 'web-push';

const make = () => randomBytes(24).toString('hex');

export async function ensureSecrets(config, db, logger = console) {
  if (!config.webhookSecret) {
    config.webhookSecret = (await db.getOrCreateSetting('webhook_secret', make)).value;
  }
  if (!config.adminToken) {
    const { value, created } = await db.getOrCreateSetting('admin_token', make);
    config.adminToken = value;
    if (created) {
      logger.log(`\n==== Your admin token (save it; shown once) ====\n${value}\nRetrieve it later with: npm run admin-token\n`);
    }
  }
  // Keys for phone notifications (Web Push). Set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY to bring your own.
  if (!config.push.publicKey || !config.push.privateKey) {
    const keys = JSON.parse((await db.getOrCreateSetting('vapid_keys', () => JSON.stringify(webpush.generateVAPIDKeys()))).value);
    config.push.publicKey = keys.publicKey; config.push.privateKey = keys.privateKey;
  }
  return config;
}
