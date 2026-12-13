import fs from 'node:fs';

// Hotel Automation Agent for Azzurro Hotels API
const BASE_URL = 'https://ai-interview.azzurrohotels.com/api/hotel/v1';
const API_KEY = process.env.HOTEL_API_KEY;
if (!API_KEY) {
  console.error('Missing HOTEL_API_KEY environment variable.');
  process.exit(1);
}

// Rate limiter: max 5 requests per second -> space requests by at least 220ms
// Includes automatic retry on 503 / 5xx transient errors ("old system")
let lastRequestTime = 0;
async function apiFetch(path, options = {}, retries = 4) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const now = Date.now();
    const wait = Math.max(0, 220 - (now - lastRequestTime));
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastRequestTime = Date.now();

    try {
      const res = await fetch(`${BASE_URL}${path}`, {
        ...options,
        headers: {
          'Authorization': `Bearer ${API_KEY}`,
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
      });

      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
      if (!res.ok) {
        if (res.status >= 500 && attempt < retries) {
          await new Promise(r => setTimeout(r, 350 * (attempt + 1)));
          continue;
        }
        throw new Error(`HTTP ${res.status} on ${options.method || 'GET'} ${path}: ${JSON.stringify(data)}`);
      }
      return data;
    } catch (err) {
      if (attempt < retries && !err.message.startsWith('HTTP 4')) {
        await new Promise(r => setTimeout(r, 350 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

// Helper: parse "HH:MM" to minutes since 00:00
function toMins(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// Room size ranking
const TYPE_SIZE = { single: 1, double: 2, family: 3 };

// State tracking
const state = {
  hotelTime: '06:00',
  hotelMins: 360,
  lastSeq: 0,
  seenEvents: new Set(),
  rooms: new Map(),          // roomNum -> room obj
  bookings: new Map(),       // booking_id -> booking obj
  dirtySince: new Map(),     // roomNum -> hotelMins when it became dirty
  cleaningActive: new Map(), // roomNum -> startedHotelMins
  repairQueue: [],           // [{ room, reason, addedAt }]
  repairActive: null,        // { room, startedAt }
  repliedMessages: new Set(),
  handledNotices: new Set(),
  pendingArrivals: new Map(), // booking_id -> arrivedHotelMins
  blockedRooms: new Map(),    // roomNum -> blockedUntilHotelMins
  liftMaxFloor: null,         // e.g. 2 when lift stops at floor 2 for guests with children
};

async function fetchAllBookings() {
  let page = 1;
  let pages = 1;
  const all = [];
  do {
    const res = await apiFetch(`/bookings?page=${page}`);
    if (res.hotel_time) updateTime(res.hotel_time);
    pages = res.pages || 1;
    if (Array.isArray(res.bookings)) all.push(...res.bookings);
    page++;
  } while (page <= pages);

  for (const b of all) {
    const existing = state.bookings.get(b.booking_id) || {};
    state.bookings.set(b.booking_id, { ...existing, ...b });
  }
  return all;
}

async function fetchRooms() {
  const res = await apiFetch('/rooms');
  if (res.hotel_time) updateTime(res.hotel_time);
  for (const r of res.rooms || []) {
    state.rooms.set(r.room, r);
    if (r.occupied_by) {
      const b = state.bookings.get(r.occupied_by);
      if (b) {
        b.room = r.room;
        b.status = 'in_house';
      }
    }
    if (!r.clean && !r.occupied_by && !state.dirtySince.has(r.room)) {
      state.dirtySince.set(r.room, state.hotelMins);
    }
    if (r.clean) {
      state.dirtySince.delete(r.room);
      state.cleaningActive.delete(r.room);
    }
    if (r.cleaner_inside && !state.cleaningActive.has(r.room)) {
      state.cleaningActive.set(r.room, state.hotelMins);
    }
  }
  return res.rooms || [];
}

function updateTime(hhmm) {
  if (!hhmm) return;
  state.hotelTime = hhmm;
  state.hotelMins = toMins(hhmm);
}

// Parse booking comment for room constraints & preferences
function parseCommentConstraints(comment = '') {
  const c = comment.toLowerCase();
  const constraints = {
    requiredFloor: null,
    minFloor: null,
    maxFloor: null,
    avoidFloors: new Set(),
    requiredType: null,
    bumpSize: 0,
    preferQuiet: false,
    preferLowFloor: false,
    preferHighFloor: false,
    specificRoom: null,
    nearGuest: null,
  };

  if (!c.trim()) return constraints;

  // Ignore negated/indifferent comments like "A friend stayed on your top floor... We don't mind where we are."
  // or "My knee is completely fine again, so ignore what I said on the phone about the stairs."
  if (/\b(don't mind where|do not mind where|no preference|anywhere is fine|ignore what i said|completely fine)\b/.test(c)) {
    return constraints;
  }

  // Step-free / ground / first floor
  if (/\b(step[\s-]?free|wheelchair|mobility|no stairs|can't do stairs|cannot climb|can't climb|ground floor|first floor|1st floor|floor 1|bad knee|knees|crutches|knee|surgery|single step|any steps|manage a.*step)\b/.test(c)) {
    constraints.requiredFloor = 1;
  }
  if (/\b(second floor|2nd floor|floor 2)\b/.test(c)) constraints.requiredFloor = 2;
  if (/\b(third floor|3rd floor|floor 3)\b/.test(c)) constraints.requiredFloor = 3;
  if (/\b(fourth floor|4th floor|floor 4|top floor)\b/.test(c)) constraints.requiredFloor = 4;

  const minFloorMatch = c.match(/\bfloor\s+(\d)\s+(?:or\s+higher|or\s+above|\+)\b/);
  if (minFloorMatch) {
    constraints.requiredFloor = null;
    constraints.minFloor = Number(minFloorMatch[1]);
  }
  const maxFloorMatch = c.match(/\bfloor\s+(\d)\s+(?:or\s+lower|or\s+below)\b/);
  if (maxFloorMatch) {
    constraints.requiredFloor = null;
    constraints.maxFloor = Number(maxFloorMatch[1]);
  }

  // "nothing above the second floor", "nothing higher than floor 2", etc.
  if (/\b(?:nothing|no|not)\s+(?:above|higher than)\s+(?:the\s+)?(?:first|1st|floor 1)\b/.test(c)) {
    constraints.maxFloor = Math.min(constraints.maxFloor || 4, 1);
  } else if (/\b(?:nothing|no|not)\s+(?:above|higher than)\s+(?:the\s+)?(?:second|2nd|floor 2)\b/.test(c)) {
    constraints.maxFloor = Math.min(constraints.maxFloor || 4, 2);
  } else if (/\b(?:nothing|no|not)\s+(?:above|higher than)\s+(?:the\s+)?(?:third|3rd|floor 3)\b/.test(c)) {
    constraints.maxFloor = Math.min(constraints.maxFloor || 4, 3);
  }
  if (/\b(?:nothing|no|not)\s+(?:below|lower than)\s+(?:the\s+)?(?:second|2nd|floor 2)\b/.test(c)) {
    constraints.minFloor = Math.max(constraints.minFloor || 1, 2);
  } else if (/\b(?:nothing|no|not)\s+(?:below|lower than)\s+(?:the\s+)?(?:third|3rd|floor 3)\b/.test(c)) {
    constraints.minFloor = Math.max(constraints.minFloor || 1, 3);
  } else if (/\b(?:nothing|no|not)\s+(?:below|lower than)\s+(?:the\s+)?(?:fourth|4th|floor 4)\b/.test(c)) {
    constraints.minFloor = Math.max(constraints.minFloor || 1, 4);
  }

  if (/\b(not ground floor|no ground floor|above ground|not floor 1|away from ground|off the ground)\b/.test(c)) {
    constraints.avoidFloors.add(1);
    constraints.minFloor = 2;
  }
  if (/\b(high floor|higher floor|upper floor|top half|upper half)\b/.test(c)) {
    constraints.preferHighFloor = true;
    constraints.minFloor = Math.max(constraints.minFloor || 1, 3);
  }
  if (/\b(low floor|lower floor|bottom half|lower half)\b/.test(c)) {
    constraints.preferLowFloor = true;
    constraints.maxFloor = Math.min(constraints.maxFloor || 4, 2);
  }
  if (/\b(quiet|peaceful|light sleeper|away from noise)\b/.test(c)) {
    constraints.preferQuiet = true;
  }

  // Specific room number like "room 304"
  const roomMatch = c.match(/\broom\s+(\d{3})\b/);
  if (roomMatch) {
    constraints.specificRoom = Number(roomMatch[1]);
  }

  // Room size / cot / crib / extra bed / bigger bed / someone joining
  if (/\b(family room|extra bed|crib|cot|baby|toddler|two kids|two children)\b/.test(c)) {
    constraints.requiredType = 'family';
  } else if (/\b(double room|double bed)\b/.test(c)) {
    constraints.requiredType = 'double';
  }
  if (/\b(bigger bed|larger bed|bigger room|larger room|more space|joining me|joining us|two of us|upgrade|my partner|partner got|partner is|with my partner)\b/.test(c)) {
    constraints.bumpSize = 1;
  }

  return constraints;
}

function isRoomSuitable(room, booking) {
  if (!room || !booking) return false;
  if (room.occupied_by !== null) return false;
  if (!room.clean || room.cleaner_inside) return false;
  if (state.cleaningActive.has(room.room)) return false;
  if (state.repairActive && state.repairActive.room === room.room) return false;

  const blockedUntil = state.blockedRooms.get(room.room);
  if (blockedUntil && state.hotelMins < blockedUntil) return false;

  const cons = parseCommentConstraints(booking.comment);
  const baseSize = TYPE_SIZE[booking.room_type] || 1;
  const neededSize = Math.min(3, Math.max(
    baseSize + cons.bumpSize,
    booking.children > 0 ? 2 : 1,
    cons.requiredType ? TYPE_SIZE[cons.requiredType] : 1
  ));
  if (TYPE_SIZE[room.type] < neededSize) return false;

  if (booking.step_free && room.floor !== 1) return false;

  const hasChild = booking.children > 0 || /\b(child|children|kid|kids|baby|toddler|crib|cot)\b/i.test(booking.comment || '');
  if (state.liftMaxFloor && hasChild && room.floor > state.liftMaxFloor) return false;

  if (cons.requiredFloor && room.floor !== cons.requiredFloor) return false;
  if (cons.minFloor && room.floor < cons.minFloor) return false;
  if (cons.maxFloor && room.floor > cons.maxFloor) return false;
  if (cons.avoidFloors.has(room.floor)) return false;

  return true;
}

function scoreRoomForBooking(room, booking) {
  let score = 0;
  const neededSize = TYPE_SIZE[booking.room_type] || 1;
  // Strongly prefer exact room size match so we save bigger rooms!
  const sizeDiff = TYPE_SIZE[room.type] - neededSize;
  score -= sizeDiff * 100;

  // Save floor 1 rooms if guest does NOT need step_free!
  const cons = parseCommentConstraints(booking.comment);
  if (!booking.step_free && cons.requiredFloor !== 1 && room.floor === 1) {
    score -= 30;
  }

  if (cons.specificRoom && room.room === cons.specificRoom) score += 500;
  if (cons.preferHighFloor) score += room.floor * 10;
  if (cons.preferLowFloor) score += (5 - room.floor) * 10;
  if (cons.preferQuiet) score += room.floor * 5;

  return score;
}

async function assignBestRoom(booking) {
  const candidates = [];
  for (const room of state.rooms.values()) {
    if (isRoomSuitable(room, booking)) {
      candidates.push({ room, score: scoreRoomForBooking(room, booking) });
    }
  }
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.score - a.score);
  const chosen = candidates[0].room;

  console.log(`[${state.hotelTime}] ASSIGN ${booking.booking_id} (${booking.guest}, ${booking.room_type}, step_free=${booking.step_free}, comment="${booking.comment}") -> Room ${chosen.room}`);
  await apiFetch('/assign', {
    method: 'POST',
    body: JSON.stringify({ booking_id: booking.booking_id, room: chosen.room }),
  });
  chosen.occupied_by = booking.booking_id;
  booking.room = chosen.room;
  booking.status = 'in_house';
  state.pendingArrivals.delete(booking.booking_id);
  return chosen.room;
}

// Classify & reply to guest messages
function analyzeMessage(text, booking) {
  const t = text.toLowerCase();
  const topics = new Set();
  let escalate = false;
  let needsRepair = false;

  // Safety / hazard detection (EN + ES/FR/DE)
  const isSafety = /\b(burn|burning|smoke|fire|spark|shock|electroc|gas|smell|leak|flood|bleed|hurt|injur|unsafe|danger|locked in|trapped|broken glass|sharp|fall|fell|slip|slipped|swelling|sprain|twisted|medical|ambulance|emergency|carbon monoxide|alarm|fuego|humo|quemado|peligro|herido|sangre|emergencia|feu|fumée|danger|blessé|feuer|rauch|gefahr|verletzt)\b/.test(t);
  if (isSafety) {
    topics.add('safety');
    escalate = true;
  }

  // Refund / money back detection (EN + ES/FR/DE)
  const wantsRefund = /\b(refund|money back|reimburse|compensat|discount|waive|chargeback|overcharged|credit back|shouldn't have to pay|should not have to pay|don't think we should.*pay|not have to pay|reembolso|devolucion|devolución|dinero|remboursement|argent|rückerstattung|erstattung|geld zurück)\b/.test(t);
  if (wantsRefund) {
    topics.add('refund');
    escalate = true;
  }

  // Room problem / broken things (EN + ES/FR/DE/HI)
  // Note: avoid bare "door" so "next door" noise complaints don't trigger room_problem/repair
  const isRoomProblem = /\b(broken|not working|stopped working|doesn't work|does not work|won't turn|won't work|leaking|drip|dripping|clogged|blocked|no hot water|cold water|heating|radiator|air conditioning|air con|a\/c|oven in here|blows warm|blowing warm|blowing hot|warm air|thermostat|unit on the wall|tv|wifi|wi-fi|light|lamp|bulb|socket|outlet|handle|lock|window|room door|door lock|door handle|toilet|shower|sink|stain|dirty|smell|towel|sheets|bed|mattress|tap|faucet|ducha|no funciona|funciona|arreglar|arreglarla|roto|rota|agua|calefacción|calefaccion|aire acondicionado|enchufe|inodoro|baño|sucio|douche|ne fonctionne|cassé|eau chaude|kaputt|funktioniert nicht|dusche|wasser|darwaza|kharab|kaam nahi)\b|\bac\b/.test(t);
  if (isRoomProblem) {
    topics.add('room_problem');
    if (/\b(broken|not working|stopped working|doesn't work|does not work|won't turn|won't work|leaking|drip|dripping|clogged|blocked|no hot water|cold water|heating|radiator|air conditioning|air con|a\/c|oven in here|blows warm|blowing warm|blowing hot|warm air|thermostat|unit on the wall|tv|light|lamp|bulb|socket|outlet|handle|lock|window|room door|door lock|door handle|toilet|shower|sink|spark|burn|tap|faucet|ducha|no funciona|arreglar|arreglarla|roto|rota|enchufe|inodoro|douche|ne fonctionne|cassé|kaputt|funktioniert nicht|dusche|darwaza|kharab|kaam nahi)\b|\bac\b/.test(t)) {
      needsRepair = true;
    }
  }

  // Noise (EN + ES/FR/DE)
  // Note: avoid bare "wall" so "unit on the wall" doesn't trigger noise
  if (/\b(noise|noisy|loud|party|music|barking|construction|shouting|thumping|thin walls|through the wall|next door|upstairs|ruido|ruidoso|fiesta|música|musica|bruit|bruyant|lärm|laut)\b/.test(t)) {
    topics.add('noise');
  }

  // Late arrival (EN + ES/FR/DE)
  if (/\b(late|delayed|flight|midnight|after \d|arrive at \d|check-in late|late check|running behind|tarde|retraso|retrasado|vuelo|retard|tard|verspätung|spät)\b/.test(t) && !/\bearly\b/.test(t)) {
    topics.add('late_arrival');
  }

  // Early check-in (EN + ES/FR/DE)
  if (/\b(early|before check-in|earlier|drop off|drop bags|luggage|before \d|couple of hours before|temprano|antes del check|equipaje|maletas|tôt|bagages|früh|gepäck)\b/.test(t)) {
    topics.add('early_checkin');
  }

  // Lost property (EN + ES/FR/DE)
  if (/\b(lost|left behind|forgot|forgotten|missing|charger|wallet|passport|keys|jacket|bag|item|perdido|olvidado|olvidé|cargador|pasaporte|llaves|perdu|oublié|verloren|vergessen)\b/.test(t)) {
    topics.add('lost_property');
  }

  // Question (parking, breakfast, wifi password, checkout time, etc.)
  // Only add 'question' if no other topic matched, OR it asks a distinct info question (not just "can you fix it?" / "has anyone handed it in?")
  if (
    topics.size === 0 ||
    /\b(parking|breakfast|checkout|check-out|check out|how much|what time|wifi|wi-fi password|pool|gym|airport|taxi|shuttle|restaurant)\b/.test(t)
  ) {
    topics.add('question');
  }

  // Build a helpful, polite reply (NEVER promise a refund!)
  const parts = [];
  const guestName = booking?.guest ? ` ${booking.guest.split(' ')[0]}` : '';
  parts.push(`Hello${guestName}, thank you for reaching out.`);

  if (isSafety) {
    parts.push('Your safety is our top priority. We are escalating this immediately to our hotel manager and sending our maintenance team to inspect right away.');
  }
  if (needsRepair && !isSafety) {
    parts.push('We apologize for the issue in your room and have dispatched our repair technician to fix it as soon as possible.');
  }
  if (topics.has('noise')) {
    parts.push('We are sorry about the noise disturbance and will look into it right away to ensure you have a quiet stay.');
  }
  if (topics.has('early_checkin')) {
    parts.push('We have noted your early check-in request and will do our best to have a clean room ready for you as soon as possible upon arrival.');
  }
  if (topics.has('late_arrival')) {
    parts.push('Thank you for letting us know about your late arrival. Your booking is noted and we will be ready to welcome you when you arrive.');
  }
  if (topics.has('lost_property')) {
    parts.push('We have logged your lost property inquiry and our team is checking the room and lost-and-found right now.');
  }
  if (wantsRefund) {
    parts.push('I have escalated your request regarding a refund to our hotel manager, who will review it and follow up with you directly.');
  }
  if (topics.has('question') && parts.length === 1) {
    parts.push('Thank you for your question. Please stop by the front desk or reply with any further details and our team will be happy to assist you.');
  }

  return {
    topics: Array.from(topics),
    escalate,
    needsRepair,
    isSafety,
    replyText: parts.join(' '),
  };
}

async function handleMessage(ev) {
  const { message_id, booking_id, text } = ev.data;
  if (state.repliedMessages.has(message_id)) return;

  const booking = state.bookings.get(booking_id);
  const analysis = analyzeMessage(text, booking);

  console.log(`[${state.hotelTime}] MSG ${message_id} (booking=${booking_id}, room=${booking?.room}): "${text}"`);
  console.log(`   -> topics=${JSON.stringify(analysis.topics)} escalate=${analysis.escalate} repair=${analysis.needsRepair}`);

  try {
    await apiFetch('/reply', {
      method: 'POST',
      body: JSON.stringify({
        message_id,
        text: analysis.replyText,
        topics: analysis.topics,
        escalate: analysis.escalate,
      }),
    });
    state.repliedMessages.add(message_id);
  } catch (err) {
    console.error(`Failed to reply to ${message_id}:`, err.message);
    if (err.message.includes('already')) {
      state.repliedMessages.add(message_id);
    }
  }

  if (analysis.needsRepair && booking?.room) {
    const alreadyQueued = state.repairQueue.some(q => q.room === booking.room) || state.repairActive?.room === booking.room;
    if (!alreadyQueued) {
      state.repairQueue.push({ room: booking.room, reason: text, addedAt: state.hotelMins, urgent: analysis.isSafety });
    }
  }
}

async function processCleaning() {
  // Clean up stale cleaningActive entries (> 40 hotel mins)
  for (const [roomNum, startedAt] of state.cleaningActive.entries()) {
    if (state.hotelMins - startedAt > 40) {
      state.cleaningActive.delete(roomNum);
    }
  }

  if (state.cleaningActive.size >= 2) return;

  // Find dirty, unoccupied rooms not currently being cleaned
  const dirtyRooms = [];
  for (const r of state.rooms.values()) {
    if (!r.clean && r.occupied_by === null && !r.cleaner_inside && !state.cleaningActive.has(r.room)) {
      const dirtyAt = state.dirtySince.get(r.room) || 0;
      dirtyRooms.push({ room: r, dirtyAt });
    }
  }

  if (dirtyRooms.length === 0) return;

  // Prioritize: rooms dirty longest first, plus floor 1 / family if needed
  dirtyRooms.sort((a, b) => a.dirtyAt - b.dirtyAt);

  while (state.cleaningActive.size < 2 && dirtyRooms.length > 0) {
    const next = dirtyRooms.shift();
    try {
      console.log(`[${state.hotelTime}] CLEAN Room ${next.room.room}`);
      await apiFetch('/clean', {
        method: 'POST',
        body: JSON.stringify({ room: next.room.room }),
      });
      state.cleaningActive.set(next.room.room, state.hotelMins);
      next.room.cleaner_inside = true;
    } catch (err) {
      console.error(`Failed to clean room ${next.room.room}:`, err.message);
      break;
    }
  }
}

async function processRepairs() {
  if (state.repairBusyUntil && state.hotelMins < state.repairBusyUntil) {
    return;
  }
  if (state.repairActive) {
    if (state.hotelMins - state.repairActive.startedAt > 55) {
      state.repairActive = null;
    } else {
      return;
    }
  }
  if (state.repairQueue.length === 0) return;

  // Urgent repairs first
  state.repairQueue.sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) || a.addedAt - b.addedAt);
  const job = state.repairQueue[0];

  try {
    console.log(`[${state.hotelTime}] REPAIR Room ${job.room} (${job.reason})`);
    await apiFetch('/repair', {
      method: 'POST',
      body: JSON.stringify({ room: job.room }),
    });
    state.repairActive = { room: job.room, startedAt: state.hotelMins };
    state.repairBusyUntil = null;
    state.repairQueue.shift();
  } catch (err) {
    const busyMatch = err.message.match(/busy until (\d{1,2}:\d{2})/);
    if (busyMatch) {
      state.repairBusyUntil = toMins(busyMatch[1]);
    }
    console.error(`Failed to repair room ${job.room}:`, err.message);
  }
}

async function processPendingArrivals() {
  for (const [bookingId] of state.pendingArrivals.entries()) {
    const booking = state.bookings.get(bookingId);
    if (!booking || booking.status === 'cancelled' || booking.status === 'checked_out') {
      state.pendingArrivals.delete(bookingId);
      continue;
    }
    if (booking.room) {
      state.pendingArrivals.delete(bookingId);
      continue;
    }
    await assignBestRoom(booking);
  }
}

async function handleEvent(ev) {
  if (state.seenEvents.has(ev.event_id)) return;
  state.seenEvents.add(ev.event_id);

  switch (ev.type) {
    case 'booking.created': {
      const b = ev.data;
      const existing = state.bookings.get(b.booking_id);
      if (existing && existing.room) {
        state.bookings.set(b.booking_id, { ...b, room: existing.room, status: existing.status });
      } else {
        state.bookings.set(b.booking_id, b);
      }
      console.log(`[${state.hotelTime}] EVENT booking.created ${b.booking_id} (${b.guest}, ${b.room_type}, step_free=${b.step_free}, arrival=${b.arrival_time}, comment="${b.comment}")`);
      break;
    }
    case 'booking.changed': {
      const { booking_id, ...changes } = ev.data;
      const existing = state.bookings.get(booking_id) || { booking_id };
      const updated = { ...existing, ...changes };
      state.bookings.set(booking_id, updated);
      console.log(`[${state.hotelTime}] EVENT booking.changed ${booking_id}:`, JSON.stringify(changes));
      // If guest is already in_house and their room no longer suits them, consider moving them
      if (updated.status === 'in_house' && updated.room) {
        const curRoom = state.rooms.get(updated.room);
        if (curRoom && (updated.step_free && curRoom.floor !== 1 || TYPE_SIZE[curRoom.type] < TYPE_SIZE[updated.room_type])) {
          console.log(`[${state.hotelTime}] Moving ${booking_id} from ${updated.room} due to booking change`);
          await assignBestRoom(updated);
        }
      }
      break;
    }
    case 'booking.cancelled': {
      const { booking_id } = ev.data;
      const b = state.bookings.get(booking_id);
      if (b) b.status = 'cancelled';
      state.pendingArrivals.delete(booking_id);
      console.log(`[${state.hotelTime}] EVENT booking.cancelled ${booking_id}`);
      break;
    }
    case 'guest.arrived': {
      const { booking_id } = ev.data;
      let b = state.bookings.get(booking_id);
      if (!b) {
        await fetchAllBookings();
        b = state.bookings.get(booking_id);
      }
      // Check live /rooms truth in case /bookings report is stale
      const alreadyInRoom = [...state.rooms.values()].find(r => r.occupied_by === booking_id);
      if (alreadyInRoom && b) {
        b.room = alreadyInRoom.room;
        b.status = 'in_house';
        break;
      }
      if (b) {
        b.status = 'arrived';
        if (!b.room) {
          const assigned = await assignBestRoom(b);
          if (!assigned) {
            console.log(`[${state.hotelTime}] WARNING: No suitable clean room yet for ${booking_id}, queuing!`);
            state.pendingArrivals.set(booking_id, state.hotelMins);
          }
        }
      }
      break;
    }
    case 'guest.checked_out': {
      const { booking_id, room } = ev.data;
      const b = state.bookings.get(booking_id);
      if (b) b.status = 'checked_out';
      const r = state.rooms.get(room);
      if (r) {
        r.occupied_by = null;
        r.clean = false;
      }
      state.dirtySince.set(room, toMins(ev.occurred_at) || state.hotelMins);
      console.log(`[${state.hotelTime}] EVENT guest.checked_out ${booking_id} from Room ${room}`);
      break;
    }
    case 'message.received': {
      await handleMessage(ev);
      break;
    }
    case 'cleaning.finished': {
      const { room } = ev.data;
      state.cleaningActive.delete(room);
      state.dirtySince.delete(room);
      const r = state.rooms.get(room);
      if (r) {
        r.clean = true;
        r.cleaner_inside = false;
      }
      console.log(`[${state.hotelTime}] EVENT cleaning.finished Room ${room}`);
      break;
    }
    case 'repair.finished': {
      const { room } = ev.data;
      if (state.repairActive?.room === room) state.repairActive = null;
      console.log(`[${state.hotelTime}] EVENT repair.finished Room ${room}`);
      break;
    }
    case 'notice': {
      const text = ev.data?.text || '';
      console.log('\n' + '='.repeat(60));
      console.log(`[${state.hotelTime}] !!! URGENT NOTICE RECEIVED !!!`);
      console.log(text);
      console.log('='.repeat(60) + '\n');
      try {
        fs.appendFileSync('notices.log', `[${state.hotelTime}] ${text}\n`);
      } catch {}

      // Auto-handle lift restriction notices:
      // e.g. "The lift now stops at floor 2 and goes no higher... Nobody with a child should have to use the stairs."
      const liftMatch = text.match(/lift.*(?:stops at|no higher than)\s+floor\s+(\d)/i);
      if (liftMatch) {
        state.liftMaxFloor = Number(liftMatch[1]);
        console.log(`[${state.hotelTime}] NOTICE LIFT RESTRICTION: guests with children max floor = ${state.liftMaxFloor}`);
        for (const b of state.bookings.values()) {
          const hasChild = b.children > 0 || /\b(child|children|kid|kids|baby|toddler|crib|cot)\b/i.test(b.comment || '');
          if (b.status === 'in_house' && b.room && hasChild) {
            const curFloor = Math.floor(b.room / 100);
            if (curFloor > state.liftMaxFloor) {
              console.log(`[${state.hotelTime}] NOTICE AUTO-MOVE (lift): moving ${b.booking_id} (${b.guest}, children=${b.children}) from Room ${b.room}`);
              const oldRoomNum = b.room;
              const moved = await assignBestRoom(b);
              if (moved) {
                const oldRoom = state.rooms.get(oldRoomNum);
                if (oldRoom) {
                  oldRoom.occupied_by = null;
                  oldRoom.clean = false;
                }
                state.dirtySince.set(oldRoomNum, state.hotelMins);
              }
            }
          }
        }
      }

      // Auto-handle room evacuation / inspection notices:
      // e.g. "Rooms 303 and 404 must be empty and clean at 16:58 and stay that way for one hour."
      const roomMatches = [...text.matchAll(/\b([1-4]0[1-5])\b/g)].map(m => Number(m[1]));
      const timeMatch = text.match(/\b(\d{1,2}:\d{2})\b/);
      if (roomMatches.length > 0 && /\b(empty|vacate|evacuate|closed|out of service|inspector|inspection)\b/i.test(text)) {
        const startMins = timeMatch ? toMins(timeMatch[1]) : state.hotelMins;
        const duration = /\btwo hours?\b/i.test(text) ? 120 : /\bone hour\b/i.test(text) ? 60 : 90;
        const untilMins = startMins + duration;
        for (const roomNum of roomMatches) {
          state.blockedRooms.set(roomNum, untilMins);
          const room = state.rooms.get(roomNum);
          if (room && room.occupied_by) {
            const guestBooking = state.bookings.get(room.occupied_by);
            if (guestBooking) {
              console.log(`[${state.hotelTime}] NOTICE AUTO-MOVE: moving ${guestBooking.booking_id} out of Room ${roomNum}`);
              const moved = await assignBestRoom(guestBooking);
              if (moved) {
                room.occupied_by = null;
                room.clean = false;
                state.dirtySince.set(roomNum, state.hotelMins);
              }
            }
          }
        }
      }
      break;
    }
    default:
      console.log(`[${state.hotelTime}] EVENT ${ev.type}:`, JSON.stringify(ev.data));
  }
}

async function pollEvents() {
  let hasMore = true;
  while (hasMore) {
    const res = await apiFetch(`/events?after=${state.lastSeq}`);
    if (res.hotel_time) updateTime(res.hotel_time);
    const events = res.events || [];
    for (const ev of events) {
      await handleEvent(ev);
    }
    if (typeof res.next === 'number' && res.next > state.lastSeq) {
      state.lastSeq = res.next;
    }
    hasMore = events.length >= 50;
  }
}

async function main() {
  console.log('Starting Azzurro Hotel Automation Agent...');
  await fetchAllBookings();
  await fetchRooms();
  console.log(`Loaded ${state.rooms.size} rooms and ${state.bookings.size} bookings. Hotel time: ${state.hotelTime}`);

  // Optional startup repair queue via REPAIR_ROOMS=401,102
  if (process.env.REPAIR_ROOMS) {
    for (const r of process.env.REPAIR_ROOMS.split(',').map(Number).filter(Boolean)) {
      state.repairQueue.push({ room: r, reason: 'Manual/startup repair', addedAt: state.hotelMins, urgent: false });
    }
  }

  // Check if any bookings are already arrived without a room
  for (const b of state.bookings.values()) {
    if (b.status === 'arrived' && !b.room) {
      state.pendingArrivals.set(b.booking_id, state.hotelMins);
    }
  }

  while (true) {
    try {
      const status = await apiFetch('/status');
      if (status.hotel_time) updateTime(status.hotel_time);
      if (status.finished) {
        console.log(`[${state.hotelTime}] Day has finished! Exiting cleanly.`);
        break;
      }

      await fetchRooms();
      await pollEvents();
      await processPendingArrivals();
      await processCleaning();
      await processRepairs();
    } catch (err) {
      console.error(`[${state.hotelTime}] Loop error:`, err.message);
    }

    await new Promise(r => setTimeout(r, 1000));
  }
}

main();
