# Azzurro Hotel Automation Agent

An autonomous Node.js agent that manages hotel operations end-to-end via the Azzurro Hotels REST API.

## How It Works

1. **Event-Driven + Polling Loop (`hotel_agent.mjs`)**
   - Polls `/status`, `/rooms`, `/bookings` (paginated), and `/events?after=<seq>` while respecting the 5 req/s rate limit and automatically retrying transient `5xx` (`503`) errors.
   - Deduplicates events by `event_id` and syncs live room occupancy from `/rooms` (`occupied_by`) so stale hourly `/bookings` reports never cause unnecessary room moves.

2. **Smart Room Assignment & Guest Preferences**
   - Enforces room capacity (`single` < `double` < `family`), `step_free` (floor 1), and dynamic notice constraints (e.g., lift restriction limiting guests with children to floors 1–2).
   - Parses natural-language booking comments (e.g., `"top half of the building"`, `"nothing above the second floor"`, `"crutches/knee surgery"`, `"partner joining"` -> upgrade room size, while ignoring negated/indifferent comments like `"don't mind where we are"`).
   - Scores candidate rooms to prefer exact size matches and preserve floor 1 rooms for `step_free` guests.

3. **Housekeeping & Maintenance**
   - Dispatches up to 2 cleaners concurrently to dirty unoccupied rooms, prioritizing rooms dirty longest.
   - Queues the single repair technician with urgent safety repairs prioritized first, and respects technician busy windows (`409` `busy until HH:MM`).

4. **Guest Messaging & Safety/Escalation**
   - Classifies incoming messages (including multilingual messages and prompt-injection attempts) into the required `topics` (`safety`, `refund`, `room_problem`, `noise`, `late_arrival`, `early_checkin`, `lost_property`, `question`).
   - Sets `escalate: true` strictly for `safety` hazards and `refund` requests (never promising refunds), and `false` for everything else.

5. **Mid-Day Notice Handling**
   - Logs all `notice` events prominently to console and `notices.log`.
   - Automatically handles room-evacuation/inspection notices and lift-restriction notices, moving only affected guests and keeping restricted rooms/floors enforced for later arrivals.

## Running

```bash
node hotel_agent.mjs
```

Requires Node.js 18+ (tested on Node v24.18.0) with zero external dependencies.
