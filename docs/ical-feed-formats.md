# OTA / PMS iCal feed formats — reference matrix

How each platform represents bookings, owner blocks, tentative holds, and
cancellations in its exported `.ics` feed. This is the source of truth for the
classifier in `api/_lib/ical.js` (`classifyEvent`). All feeds sit on top of the
RFC 5545 iCalendar standard but each platform writes its own `SUMMARY` /
`DESCRIPTION` strings, so we classify on **structural patterns**, not exact
string matches.

## Master comparison chart

| Platform | Confirmed reservation (SUMMARY) | Owner / manual block (SUMMARY) | Tentative / hold | Cancelled | Notable DESCRIPTION / feed quirks |
|---|---|---|---|---|---|
| **Airbnb** | `Reserved` | `Airbnb (Not available)` or `Not available` | Not exported | Removed from feed | DESCRIPTION has Reservation URL (`/HM…` code) + last 4 digits of guest phone. Block UID: `…-airbnb-calendar-block@airbnb.com`; reservation UID: `…-airbnb-reservation@airbnb.com`. STATUS omitted (defaults to confirmed). |
| **VRBO** | `Reserved - [Guest Name]` | `Blocked` | `Tentative - [Guest Name]` (omitted if `?nonTentative` in export URL) | Removed from feed | Puts guest full name in SUMMARY; includes DTSTAMP. Re-exports imported external blocks as `Blocked`. |
| **Booking.com** | `CLOSED - [Guest Name]` or `Reservation` | `CLOSED - Not available` | Not exported | Removed from feed | **Often merges consecutive unavailable nights (bookings + manual closures) into a single multi-day `CLOSED` block.** |
| **Expedia** | `Reserved` or `Reserved - [Guest Name]` | `Not available` or `Blocked` | Not exported | Removed from feed | Standard VALUE=DATE; frequently omits DESCRIPTION entirely. |
| **Guesty** | `Reservation [Code]` (e.g. `Reservation BC-mk5v…`) | `Blocked by Guesty` | Included if configured in feed settings | Removed from feed | Owner stays created manually in Guesty Pro often export as `Blocked by Guesty` rather than `Reservation`. |
| **Hostfully** | `Booked` or `Reserved` | `Blocked` | Optional toggle (`Tentative reservations`) | Removed from feed | Scrubs guest PII by default on standard channel exports; separate toggle to include third-party leads. |
| **Hostaway** | `[Guest Name]` or `Reserved` | `Blocked` | Not exported | Removed from feed | Export payload varies by user role — admin-generated iCal URLs include guest phone + financial data; non-admin links strip them. |
| **Hospitable** | `Reserved - [Guest Name]` or `[Channel] - [Guest Name]` | Manual blocks **omitted** (Owner Stays export as bookings) | Not exported | Removed from feed | **Major quirk:** manual calendar blocks do NOT appear in Hospitable's outbound feed — only reservations and "Owner Stays" export. |
| **Lodgify** | `Booked` or `Reserved` | `Closed` / `Blocked` | Not exported | Removed from feed | 3 distinct export URLs (direct/closed only, all reservations incl. imported iCals, personal with masked initials like `J*** S****`). |
| **iGMS** | `[B] - [Guest Name] - [Channel]` | `Not available` / `Blocked` | Not exported | Removed from feed | `[B]` prefix for bookings; separate feed with `[C] - [Property]` + DATE-TIME timestamps for cleanings. |

## 4 universal parsing rules

1. **Cancellations delete the VEVENT.** `STATUS:CANCELLED` is essentially never
   sent in a native outbound OTA feed — the event just disappears on the next
   refresh. To detect a cancellation you must reconcile by `UID`: a UID present
   in sync N-1 that is gone in sync N = cancelled. (Our live-read design handles
   this implicitly: we recompute from a fresh fetch each time, so a cancelled
   stay simply isn't there anymore. `STATUS:CANCELLED` is still honored because
   PMS re-emitters — Operto, etc. — do send it.)
2. **Classify blocks via keyword regex**, case-insensitive:
   `/(not available|unavailable|blocked|maintenance|owner|hold|not for rent|do not rent|do not disturb)/i`.
   **Booking.com exception:** do NOT treat bare `closed` as a block — Booking.com
   writes real guests as `CLOSED - [Guest Name]`. Key on `not available`
   instead (its block phrasing is `CLOSED - Not available`).
3. **Expect UID regeneration on re-exports.** When a PMS (VRBO, Lodgify,
   Hostfully) re-exports an event it imported from Airbnb, it wraps it in a new
   UID and genericizes the summary (`Blocked`, `Airbnb (Not available)`). Never
   sync a circular loop (Airbnb → PMS → Airbnb) via iCal or blocks will
   duplicate and lock the calendar.
4. **Checkout dates are exclusive (DTEND).** Per RFC 5545,
   `DTSTART;VALUE=DATE:20260714` + `DTEND;VALUE=DATE:20260718` = check-in Jul 14,
   checkout morning of Jul 18 = 4 nights (14, 15, 16, 17). Our `daysBetween` and
   turn logic already treat DTEND as the checkout/turn date.

## How our classifier maps to this (`classifyEvent`)

Priority order:
1. `STATUS:CANCELLED` → **cancelled** (dropped before dedupe).
2. Confirmed-reservation signal (`reserved`/`booked` summary, reservation URL, or
   `reservation@`/`reservation-` UID) is captured first and **protects** the
   event — never reclassified as a block on a label alone.
3. `tentative` in summary → **tentative** (unconfirmed, excluded from turns).
4. Duration > 14 nights → **block** (platform-agnostic backstop).
5. Block UID (`calendar-block`) or block keyword (rule 2 set, minus bare
   `closed`) and not reserved → **block**.
6. Otherwise → **stay** (real guest turn).

Turns, back-to-backs, and gaps are computed from **stays only**; blocks and
tentatives are shown but excluded.

## Known limitations (feed can't tell us)

- **Booking.com merged blocks:** a real booking adjacent to a manual closure can
  export as one multi-day `CLOSED` block — indistinguishable, caught only by the
  duration cap if long enough.
- **Hospitable owner stays** export as bookings (look like guest turns); manual
  blocks are invisible entirely.
- **Lodgify bare `Closed`** blocks: short ones are missed (we exclude bare
  `closed` to protect Booking.com); duration catches long ones.
- **Empty / failed feed ≠ vacancy.** A feed that fails to fetch or returns empty
  looks identical to "everything cancelled." Never release a block or cancel a
  planned delivery on an empty/failed read — hold last-known state. (To enforce
  when the morning cron / auto-reorder is wired.)
