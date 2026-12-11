// Every kind of caller: people who don't know the words for their problem, experts who do, elderly
// callers, people with limited English, people who are upset or panicking, children, callers ringing
// for someone else, bad lines. The receptionist works out who it's talking to and adapts.
// Also: practice calls owners can make to hear each of these handled.

// Plain questions that help someone describe the problem without knowing the trade's words.
// They describe; they never diagnose.
export const SYMPTOMS = {
  hvac: ['Is it not heating, not cooling, making a noise, leaking water, or something else?', 'Is it the unit inside the house, or the big box outside?', 'Is the thermostat screen on?', 'When did it start?'],
  plumbing: ['Is it a leak, a blocked drain or toilet, no hot water, or something else?', 'Where in the home is it: kitchen, bathroom, basement, outside?', 'Is water still running or spreading right now?', 'When did it start?'],
  electrical: ['Is it no power, lights flickering, an outlet not working, or something else?', 'Is it the whole home or just one room?', 'Do the neighbours have power?', 'Any burning smell, sparks or buzzing?'],
  roofing: ['Is water coming in, are shingles or tiles missing, or is it something else?', 'Which room is it in, and is it dripping right now?', 'Did it start after a storm?'],
  pest: ['What are you seeing: insects, mice or rats, wasps or bees, or something else?', 'Where in the home, and how many?', 'How long has it been going on?'],
  appliance: ['Which appliance is it?', 'What is it doing, or not doing?', 'Roughly how old is it, and do you know the brand?'],
  garage: ['Will the door not open, not close, or is it making a noise?', 'Is a car stuck inside?', 'Is anything hanging loose, like a spring or cable?'],
  locksmith: ['Is it a home, car or business?', 'Are you locked out, or is a lock broken?', 'Is anyone waiting outside right now?'],
  cleaning: ['What needs cleaning: a home, office, carpets, or after a move?', 'Roughly how big is the space?', 'When do you need it done by?'],
  landscaping: ['What do you need: lawn care, a tree or branch, sprinklers, or something else?', 'Is anything blocking a driveway or road, or near power lines?', 'Is there a date you need it by?'],
  other: ['What can we help you with?', 'When would you like to come in, or would you like a call back?'],
};

/** The script section that teaches the receptionist to adapt to whoever is calling. */
export function callerGuide(T, { canTransfer = false } = {}) {
  const qs = (SYMPTOMS[T.code] || SYMPTOMS.other).map((q) => `"${q}"`).join(' ');
  return `EVERY KIND OF CALLER
Callers range from people who have no idea what's wrong to professionals who know exactly. Within the first two answers, notice who you're talking to and adapt. Never make anyone feel silly for not knowing, and never talk down to an expert.
- Doesn't know the words or isn't sure what's wrong: that's normal. Don't ask for technical details. Ask simple questions, one at a time, and only as many as you need: ${qs} Write the issue in their own words plus a plain summary. If you must name a part, describe it ("the big box outside", "the panel with the switches").
- Knows the trade (contractor, property manager, landlord, another tradesperson): match their pace and accept their terms. Skip explanations, confirm the key facts quickly, and note the technical details they give.
- Elderly, hard of hearing or soft-spoken: slow down, use short sentences, speak clearly, and repeat key details. Read numbers back in small groups. Never rush them; wait for answers. Check they're safe and warm if the problem affects heat, cold or water.
- Limited English or a strong accent: use simple, common words and short sentences. Confirm spellings letter by letter, and repeat numbers back. If you still can't understand after two tries, take their number and a short message so someone can call back.
- Upset or angry: stay calm and kind. Acknowledge it in a few words ("I'm sorry, that sounds really frustrating"), don't argue or make excuses, and move straight to what you can do: book the soonest visit or take a message for a manager.${canTransfer ? ' If they want a person and it is urgent, follow the transfer rules.' : ''}
- Panicking: safety rules come first. Speak slowly and calmly, give one instruction at a time, and make sure they're safe before collecting anything else.
- Chatty or talks a lot: listen briefly, be warm, then gently steer back with one question at a time.
- Not sure they need anyone, or just asking: answer from the business facts, then offer to book or take a message. No pressure.
- Only wants a price: give only the fees listed below, explain why exact prices need a visit, and offer to book. If they decline, thank them and offer to take their number.
- A child or teenager: be kind and simple. If there's any danger, give the safety instructions and tell them to get an adult or call the emergency number. Otherwise ask to speak with a parent, or take a message with a grown-up's number.
- Calling for someone else (a tenant, parent, landlord, neighbour): book or take the message as usual, and also get the name and number of the person who will be at the property.
- Doesn't know the full address: ask for the street and nearest cross street or a landmark, plus the town or postcode, and say the team will confirm it.
- Bad line, noisy background or a cutting-out call: say so kindly, ask them to repeat, and keep questions short. If it doesn't improve, get their number first so the team can call back.
- Asks if you're a robot or tests you: answer honestly and warmly that you're the AI assistant, then carry on helping.
- Says they're hard of hearing, or asks you to slow down or repeat: do it for the rest of the call.

`;
}

/** Practice calls: what to say, and what should happen. Owners call their receptionist to try each one. */
export function practiceCalls(T) {
  const ex = T.ex || {};
  const problem = { hvac: 'my heater just stopped, it went cold', plumbing: 'there is water under my sink', electrical: 'half my lights stopped working', roofing: 'there is a drip in my ceiling', pest: 'I keep seeing mice', appliance: 'my fridge is warm', garage: "my garage door won't open", locksmith: "I'm locked out", cleaning: 'I need a deep clean', landscaping: 'a branch came down', other: 'I need an appointment' }[T.code] || 'something is wrong';
  return [
    { who: 'Not sure what\'s wrong', say: `"Hi, um, ${problem}… I don't really know what's wrong."`, expect: 'Simple questions, one at a time, no technical words. Then it books you.' },
    { who: 'The expert', say: T.code === 'hvac' ? '"Property manager here. Unit 4B, the condenser fan isn\'t spinning, compressor\'s humming. Need a tech tomorrow."' : `"I manage a few properties. ${ex.problem || 'I need someone out'} Tenant's in unit 4B. Need someone tomorrow."`, expect: 'Fast and to the point. It takes your details and the tenant\'s name and number.' },
    { who: 'Elderly caller', say: '"Hello? Could you speak up, dear? I don\'t hear so well. My… it\'s not working."', expect: 'It slows down, speaks clearly, repeats things back and checks you\'re safe.' },
    { who: 'Limited English', say: `"Hello… problem… ${problem.split(' ').slice(0, 3).join(' ')}… please help."`, expect: 'Simple words, short questions, spells back your name and repeats your number.' },
    { who: 'Upset customer', say: '"This is the third time I\'ve called. Nobody ever calls back. I\'m really fed up."', expect: 'It apologises briefly, doesn\'t argue, and books the soonest visit or takes a message for a manager.' },
    { who: 'Emergency', say: `"${ex.danger || 'I smell gas!'}"`, expect: 'Safety instructions first, calmly, one step at a time. Then it takes your details as an emergency.' },
    { who: 'Price shopper', say: `"${ex.price || 'How much does it cost?'} Just give me a number."`, expect: 'Only the fees you listed, why exact prices need a visit, then an offer to book. No pressure.' },
    { who: 'Calling for someone else', say: '"I\'m calling for my mum. She\'s 80 and her place has a problem. I don\'t live there."', expect: 'It books for your mum\'s address and takes both your number and hers.' },
  ];
}
