// A call, boiled down to what an owner needs at a glance: what happened, who, when, and what to do.
// Used for phone notifications and the call list in the owner app.
import { prettyPhone } from './phone.js';

const first = (s, n = 110) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const sentence = t.match(/^.*?[.!?](\s|$)/)?.[0]?.trim() || t;
  return sentence.length > n ? `${sentence.slice(0, n - 1).trimEnd()}…` : sentence;
};
const short = (s, n = 60) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
// "Wednesday, December 16, 8 AM to 10 AM" -> "Wed Dec 16, 8–10 AM"
export function shortWindow(label) {
  const m = /^(\w+), (\w+) (\d+), (.+?) to (.+)$/.exec(String(label || ''));
  if (!m) return label || '';
  const [, wd, mon, day, a, b] = m;
  const sameHalf = a.slice(-2) === b.slice(-2);
  return `${wd.slice(0, 3)} ${mon.slice(0, 3)} ${day}, ${sameHalf ? a.slice(0, -3) : a}–${b}`;
}

/**
 * kind: 'emergency' | 'booked' | 'changed' | 'callback' | 'info' | 'hangup'
 * title: one line, ~40 chars. body: one line, ~80 chars. Both plain text.
 */
export function callBrief({ items = [], summary = '', callerPhone = '', durationS = null } = {}) {
  const who = (x) => x?.caller_name || prettyPhone(x?.caller_phone || callerPhone) || 'A caller';
  const emergency = items.find((b) => b.urgency === 'Emergency');
  const booking = items.find((b) => b.kind === 'booking');
  const message = items.find((b) => b.kind === 'message');
  if (emergency) {
    return { kind: 'emergency', title: `🚨 Emergency · ${who(emergency)}`, body: `${short(emergency.issue, 70) || 'Urgent problem'} · call back now`, itemId: emergency.id, phone: emergency.caller_phone || callerPhone };
  }
  if (booking) {
    const more = items.filter((b) => b.kind === 'booking').length > 1 ? ' (+ more)' : '';
    return { kind: 'booked', title: `📅 Booked · ${who(booking)}`, body: `${shortWindow(booking.slot_label)}${more} · ${short(booking.issue, 50) || 'Service visit'}`, itemId: booking.id, phone: booking.caller_phone || callerPhone };
  }
  if (message) {
    const urgent = message.urgency === 'Priority';
    return { kind: 'callback', title: `${urgent ? '⚠️ Urgent call back' : '📞 Call back'} · ${who(message)}`, body: short(message.issue, 80) || 'Left a message', itemId: message.id, phone: message.caller_phone || callerPhone };
  }
  if (/\b(cancel|reschedul|moved)\w*/i.test(summary)) {
    return { kind: 'changed', title: `🔁 Visit changed · ${prettyPhone(callerPhone) || 'caller'}`, body: first(summary, 80), phone: callerPhone };
  }
  if (Number.isFinite(durationS) && durationS < 20) {
    return { kind: 'hangup', title: `📵 Hung up · ${prettyPhone(callerPhone) || 'unknown number'}`, body: `After ${Math.max(1, Math.round(durationS))} seconds, before saying anything`, phone: callerPhone };
  }
  return { kind: 'info', title: `💬 Question answered · ${prettyPhone(callerPhone) || 'caller'}`, body: first(summary, 80) || 'Nothing to do', phone: callerPhone };
}
