// The owner's "get set up" checklist: what's done, what's next, and the exact codes to forward
// missed calls from their own phone to the receptionist.
import { countryOf } from './countries.js';
import { prettyPhone } from './phone.js';

/** Dial codes to forward calls to the receptionist when the owner is busy, doesn't answer or is unreachable. */
export function forwardingCodes(client) {
  const n = client.phoneNumber || '';
  if (!/^\+\d{8,15}$/.test(n)) return null;
  const C = countryOf(client), national = n.replace(`+${C.dial}`, '');
  const gsm = [
    { label: 'When you don\'t answer', code: `**61*${n}#` },
    { label: 'When you\'re on another call', code: `**67*${n}#` },
    { label: 'When your phone is off or has no signal', code: `**62*${n}#` },
  ];
  const groups = [{ carrier: C.code === 'US' ? 'AT&T, T-Mobile and most other carriers' : 'Most mobile networks', codes: gsm, cancel: '##004#' }];
  if (C.code === 'US') groups.push({ carrier: 'Verizon', codes: [{ label: 'When you\'re busy or don\'t answer', code: `*71${national}` }], cancel: '*73' });
  return { number: prettyPhone(n), groups, note: 'Dial the code from the phone customers call, then press call. You will hear a confirmation tone or message.' };
}

/** The checklist, worked out from what the shop has already done. */
export function setupSteps(client, { calls = [], bookings = [] } = {}) {
  const d = client.details || {};
  const steps = [
    { id: 'forward', title: 'Send missed calls to your receptionist', done: calls.length > 0, detail: 'Dial the forwarding code below from your shop phone.' },
    { id: 'test', title: 'Hear it for yourself', done: calls.length > 0 || Boolean(d.testCallAt), detail: 'Tap "Call me to test it", or call your receptionist from any phone.' },
    { id: 'app', title: 'Install the app and turn on notifications', done: (d.pushSubs || []).length > 0, detail: 'Get a pop-up on your phone the moment a call ends.' },
    { id: 'voice', title: 'Pick a voice and greeting', done: Boolean(d.voiceId || d.agentName || d.greeting), detail: 'Settings → Voice and greeting.' },
    { id: 'link', title: 'Share your booking link', done: Boolean(d.bookingLinkShared) || bookings.some((b) => /\(booked online\)$/.test(b.issue || '')), detail: 'Add it to Google, Facebook and your website.' },
    { id: 'review', title: 'Add your Google review link', done: Boolean(d.reviewUrl), detail: 'So you can ask happy customers for a review in one tap.' },
  ];
  return { steps, done: steps.filter((s) => s.done).length, total: steps.length };
}
