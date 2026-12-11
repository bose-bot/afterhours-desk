import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';

export const SECRET = 'test-webhook-secret-0123456789abcdef';
export const ADMIN = 'test-admin-token-0123456789abcdefgh';

export function fakeVapi({ failPhone = false, numberLater = false, availableAreas = null } = {}) {
  const calls = [];
  let n = 0;
  return {
    calls,
    failPhone,
    async createAssistant(body) { calls.push(['createAssistant', body]); return { id: `asst_${++n}` }; },
    async deleteAssistant(id) { calls.push(['deleteAssistant', id]); return {}; },
    async deletePhoneNumber(id) { calls.push(['deletePhoneNumber', id]); return {}; },
    async createCall(body) { calls.push(['createCall', body]); if (this.failCalls) throw new Error('Outbound calls are not supported on free numbers'); return { id: 'call_test_1' }; },
    async updateAssistant(id, body) { calls.push(['updateAssistant', id, body]); return { id }; },
    async createPhoneNumber(body) {
      calls.push(['createPhoneNumber', body]);
      if (this.failPhone) { const e = new Error('Vapi POST /phone-number failed (400): no numbers available'); throw e; }
      // availableAreas: list of area codes with stock; null means every area code works.
      if (availableAreas && body.numberDesiredAreaCode && !availableAreas.includes(body.numberDesiredAreaCode)) {
        throw new Error(`Vapi POST /phone-number failed (400): This area code is currently not available. Hint: Try one of 323, 213, ${availableAreas[0] || '999'}.`);
      }
      if (availableAreas && !availableAreas.length && !body.numberDesiredAreaCode) {
        return { id: `pn_${++n}`, number: '+19995550100' };
      }
      return { id: `pn_${++n}`, number: numberLater ? undefined : '+15135550199' };
    },
    async getPhoneNumber(id) { calls.push(['getPhoneNumber', id]); return { id, number: '+15135550177' }; },
    async updatePhoneNumber(id, body) { calls.push(['updatePhoneNumber', id, body]); return { id }; },
    callList: [],
    async listCalls(params) { calls.push(['listCalls', params]); return this.callList; },
  };
}

export function fakeMailer() {
  const sent = [];
  return { sent, enabled: true, async send(m) { if (m.to) sent.push(m); } };
}

export const quietLogger = { log() {}, warn() {}, error() {} };

// Set TEST_DATABASE_URL to run every test against Postgres; each app gets its own throwaway database.
const PG_ADMIN_URL = process.env.TEST_DATABASE_URL || '';

export async function freshDb() {
  if (!PG_ADMIN_URL) return { db: await openDb(':memory:'), drop: async () => {} };
  const name = `afterhours_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: PG_ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(PG_ADMIN_URL); url.pathname = `/${name}`;
  const db = await openDb({ url: url.toString() });
  return {
    db,
    drop: async () => {
      const a = new pg.Client({ connectionString: PG_ADMIN_URL });
      await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name}`); await a.end();
    },
  };
}

export async function startApp({ env = {}, vapi = fakeVapi(), now, fetchImpl, lookup } = {}) {
  const config = loadConfig({
    PUBLIC_URL: 'https://desk.example.com',
    VAPI_API_KEY: 'test',
    WEBHOOK_SECRET: SECRET,
    ADMIN_TOKEN: ADMIN,
    OPERATOR_EMAIL: 'owner@desk.example.com',
    PROVISION_MODE: 'auto',
    ...env,
  });
  const { db, drop } = await freshDb();
  const mailer = fakeMailer();
  const app = createApp({ db, vapi, mailer, config, logger: quietLogger, numberPollDelayMs: 0, now, fetchImpl, lookup });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function req(method, path, { body, headers = {} } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  }

  return {
    app, db, vapi, mailer, config, req, base,
    idle: () => app.locals.idle(),
    close: async () => { await new Promise((r) => server.close(r)); await db.close(); await drop(); },
  };
}

export const validSignup = (over = {}) => ({
  business: 'Maple Row Heating & Air',
  contact: 'Pat Jones',
  email: 'pat@maplerow.example',
  phone: '(513) 555-0142',
  area: 'Cincinnati, Blue Ash, Mason',
  workDays: 'mon-fri',
  dayStart: '08:00',
  dayEnd: '16:00',
  timezone: 'America/New_York',
  fee: '$89, waived with repair',
  oncall: '513-555-0100',
  ...over,
});
