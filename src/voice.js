// How the receptionist sounds: the owner picks a voice, a name, a tone and a pace.
// Voices are Vapi's own (provider "vapi"); "v2" ones use Vapi's newer voice model.
// See https://docs.vapi.ai/providers/voice/vapi-voices for the current list.

export const VOICES = [
  { id: 'Elliot', label: 'Elliot', desc: 'Male · calm, natural (default)', gender: 'm', v2: true },
  { id: 'Clara', label: 'Clara', desc: 'Female · natural, professional', gender: 'f', v2: true },
  { id: 'Emma', label: 'Emma', desc: 'Female · natural, friendly', gender: 'f', v2: true },
  { id: 'Savannah', label: 'Savannah', desc: 'Female · friendly, straightforward', gender: 'f', v2: true },
  { id: 'Leah', label: 'Leah', desc: 'Female · warm, gentle', gender: 'f', v2: false },
  { id: 'Zoe', label: 'Zoe', desc: 'Female · calm, soothing', gender: 'f', v2: false },
  { id: 'Kai', label: 'Kai', desc: 'Male · natural, helpful', gender: 'm', v2: true },
  { id: 'Godfrey', label: 'Godfrey', desc: 'Male · natural, professional', gender: 'm', v2: true },
  { id: 'Leo', label: 'Leo', desc: 'Male · deep, authoritative', gender: 'm', v2: false },
  { id: 'Dan', label: 'Dan', desc: 'Male · British, friendly', gender: 'm', v2: false },
  { id: 'Gustavo', label: 'Gustavo', desc: 'Male · Latin American, bright', gender: 'm', v2: false },
  { id: 'Naina', label: 'Naina', desc: 'Female · Indian English, friendly', gender: 'f', v2: true },
  { id: 'Sagar', label: 'Sagar', desc: 'Male · Indian English, friendly', gender: 'm', v2: true },
];
export const TONES = { friendly: 'Warm and friendly', professional: 'Polished and professional', calm: 'Calm and reassuring' };
export const PACES = { normal: 'Normal', patient: 'Patient: slower, more time to answer' };

/** The voice the owner picked, as Vapi expects it, or null to keep the server's default voice. */
export function chosenVoice(client) {
  const v = VOICES.find((x) => x.id === client.details?.voiceId);
  if (!v) return null;
  const multi = /^(en-es|en-fr|hi-en|ar)$/.test(client.details?.language || '');
  return { provider: 'vapi', voiceId: v.id, ...(v.v2 ? { version: 2, ...(multi ? { language: 'auto' } : {}) } : {}) };
}

/** Timing and line settings: a patient pace waits longer before answering; a quiet line drops the office sound. */
export function speechSettings(client) {
  const d = client.details || {}, out = {};
  if (d.pace === 'patient') out.startSpeakingPlan = { waitSeconds: 0.8 };
  if (d.quietLine) out.backgroundSound = 'off';
  return out;
}

/** One line for the script about tone and pace. */
export function styleLine(client) {
  const d = client.details || {};
  const tone = {
    friendly: 'Sound warm and friendly, like a helpful neighbour. Use the caller\'s first name once you know it.',
    professional: 'Sound polished and professional. Keep it courteous and efficient; no small talk.',
    calm: 'Sound calm and reassuring. Callers may be stressed: slow down, acknowledge how they feel in a few words, then help.',
  }[d.tone] || '';
  const pace = d.pace === 'patient' ? 'Speak slowly and clearly, one short sentence at a time. Give callers extra time to answer and never rush them.' : '';
  return [tone, pace].filter(Boolean).join(' ');
}
