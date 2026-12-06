import type { TicketType, TicketValues } from "@/lib/types";
import { AIRLINES, AIRPORTS } from "./reference-data";

/**
 * Best-effort heuristics that turn the text of a ticket (from a PDF or OCR) into fields.
 * Everything is shown in an editable form before saving, so it only needs to be "mostly right".
 */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** Indonesian month abbreviations that differ from English (Traveloka, tiket.com, airline e-tikets). */
const ID_MONTHS: Record<string, number> = { mei: 5, agu: 8, agt: 8, okt: 10, nop: 11, des: 12 };
/** English or Indonesian month name/abbreviation, not followed by more letters ("12NOV26" still works). */
const MONTH_RE = String.raw`(jan(?:uary|uari)?|feb(?:ruary|ruari)?|mar(?:ch|et)?|apr(?:il)?|may|mei|jun[ei]?|jul[yi]?|aug(?:ust)?|agu(?:stus)?|agt|sep(?:t|tember)?|o[ck]t(?:ober)?|nov(?:ember)?|nop(?:ember)?|de[cs](?:ember)?)(?![a-z])`;
const monthNumber = (s: string) => {
  const k = s.slice(0, 3).toLowerCase();
  return ID_MONTHS[k] ?? MONTHS.indexOf(k) + 1;
};
const pad = (n: number) => String(n).padStart(2, "0");

function detectType(t: string): TicketType {
  const s = t.toLowerCase();
  const score = (words: string[]) => words.reduce((n, w) => n + (s.includes(w) ? 1 : 0), 0);
  const scores: [TicketType, number][] = [
    ["flight", score(["flight", "boarding pass", "airline", "airport", "gate", "terminal", "baggage", "e-ticket", "e-tiket", "boarding time", "penerbangan", "bandara", "maskapai", "pnr"])],
    ["boat", score(["ferry", "vessel", "harbour", "harbor", "pier", "port", "boat", "cruise", "sailing", "jetty", "embark", "fast boat", "speedboat"])],
    ["train", score(["train", "rail", "platform", "carriage", "coach no", "shinkansen", "railway", "station"])],
    ["bus", score(["bus ", "coach", "bus station", "shuttle"])],
    ["stay", score(["hotel", "check-in date", "check-out", "checkout", "nights", "night stay", "room type", "accommodation", "property", "adults", "guest name", "booking.com", "agoda", "airbnb", "resort", "villa", "hostel", "free cancellation", "breakfast"])],
    ["event", score(["concert", "admission", "venue", "event", "entry", "museum", "show", "row "])],
  ];
  scores.sort((a, b) => b[1] - a[1]);
  return scores[0][1] > 0 ? scores[0][0] : "other";
}

type DateHit = { index: number; date: string };

export function findDates(t: string): DateHit[] {
  const hits: DateHit[] = [];
  const add = (index: number, y: number, m: number, d: number) => {
    if (m < 1 || m > 12 || d < 1 || d > 31) return;
    if (y < 100) y += 2000;
    if (y < 2000 || y > 2100) return;
    hits.push({ index, date: `${y}-${pad(m)}-${pad(d)}` });
  };
  const mon = (s: string) => monthNumber(s);
  const thisYear = new Date().getFullYear();

  // 2026-11-12
  for (const m of t.matchAll(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g)) add(m.index!, +m[1], +m[2], +m[3]);
  // 12 Nov 2026, 12-NOV-26, 12NOV, 13 Desember 2026
  for (const m of t.matchAll(new RegExp(String.raw`\b(\d{1,2})[\s\-]?${MONTH_RE}\.?(?:[\s\-,]*(\d{2,4}))?\b`, "gi")))
    add(m.index!, m[3] ? +m[3] : thisYear, mon(m[2]), +m[1]);
  // Nov 12, 2026
  for (const m of t.matchAll(new RegExp(String.raw`\b${MONTH_RE}\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b`, "gi")))
    add(m.index!, +m[3], mon(m[1]), +m[2]);
  // 12/11/2026 (assume day first unless impossible)
  for (const m of t.matchAll(/\b(\d{1,2})[/.](\d{1,2})[/.](20\d{2}|\d{2})\b/g)) {
    const a = +m[1], b = +m[2];
    if (a > 12) add(m.index!, +m[3], b, a);
    else if (b > 12) add(m.index!, +m[3], a, b);
    else add(m.index!, +m[3], b, a);
  }
  hits.sort((a, b) => a.index - b.index);
  return hits;
}

export function findTimes(t: string) {
  const out: { index: number; time: string }[] = [];
  for (const m of t.matchAll(/\b([01]?\d|2[0-3])[:.h]([0-5]\d)\s*(am|pm|AM|PM)?(?![\d.])/g)) {
    let h = +m[1];
    const ap = m[3]?.toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    out.push({ index: m.index!, time: `${pad(h)}:${m[2]}` });
  }
  return out;
}

const first = (t: string, re: RegExp, group = 1) => {
  const m = t.match(re);
  return m?.[group]?.trim() || null;
};

/**
 * Finds the value for a label, whether it sits after the label on the same line ("PNR: ABC123") or
 * below it, as on e-tickets laid out in columns or with bilingual labels:
 *   Airline Booking Code (PNR)
 *   Kode Booking Maskapai (PNR)
 *   FL38MK
 * `raw` should keep runs of spaces, which separate columns. Every match of `label` is tried in order.
 */
export function labelled(raw: string, label: RegExp, value: RegExp, opts: { lines?: number; reject?: RegExp } = {}) {
  const re = new RegExp(label.source, label.flags.includes("g") ? label.flags : label.flags + "g");
  const whole = new RegExp(`^(?:${value.source})$`, value.flags.replace("g", ""));
  for (const m of raw.matchAll(re)) {
    const after = raw.slice(m.index! + m[0].length).split("\n").slice(0, (opts.lines ?? 4) + 1);
    for (const line of after) {
      for (const chunk of line.split(/\s{2,}|\t/)) {
        const v = chunk.replace(/^[\s:#\-–|]+|[\s,;]+$/g, "").replace(/^\d{1,2}\s?\.\s+/, "").trim();
        if (v && whole.test(v) && !opts.reject?.test(v)) return v;
      }
    }
  }
  return null;
}

/** Words that show up next to name labels but are never a name (English + Indonesian). */
const NOT_A_PERSON =
  /\b(details?|detail|name|names|nama|penumpang|information|info|type|title|seat|class|ticket|tiket|number|nomor|route|rute|no|flight|facilities|fasilitas|adult|dewasa|child|anak|infant|bayi|passengers?|traveller|traveler|contact|kontak|booking|pesanan)\b/i;
const PERSON = String.raw`(?:(?:MR|MRS|MS|MISS|MSTR|DR|TUAN|NYONYA|NONA|TN|NY|NN)\.?\s+)?[A-Z][A-Za-z'.\-]+(?: [A-Z][A-Za-z'.\-/]+){0,4}`;
const stripHonorific = (n: string) => n.replace(/^(?:MR|MRS|MS|MISS|MSTR|DR|TUAN|NYONYA|NONA|TN|NY|NN)\.?\s+/i, "").replace(/\s*\/\s*(?:MR|MRS|MS|MISS|MSTR)$/i, "");

/** All-letter PNRs are fine ("QWERTY"), but not when they are an uppercase word from the page. */
const NOT_A_CODE = /^(?:NUMBER|NOMOR|BOOKING|DETAIL|DETAILS|TICKET|E-TICKET|FLIGHT|CODE|KODE|STATUS|ISSUED|CONFIRMED|PAID)$/;

const OTA: [RegExp, string][] = [
  [/traveloka/i, "Traveloka"],
  [/tiket\.com/i, "tiket.com"],
  [/trip\.com|ctrip/i, "Trip.com"],
  [/agoda/i, "Agoda"],
  [/expedia/i, "Expedia"],
  [/pegipegi/i, "Pegipegi"],
  [/klook/i, "Klook"],
  [/booking\.com/i, "Booking.com"],
];

/** Extra lines worth keeping from an e-ticket that has no field of its own. */
function flightNotes(raw: string, text: string) {
  const notes: string[] = [];
  const checked = text.match(/\b(\d{1,2})\s?kgs?\s+(?:checked\s+)?(?:bagasi|baggage|luggage)\b(?!\s+(?:kabin|cabin))/i) ??
    text.match(/\b(?:checked\s+)?(?:baggage|bagasi)(?:\s+allowance)?\s*[:\-]?\s*(\d{1,2})\s?kgs?\b/i);
  const cabin = text.match(/\b(\d{1,2})\s?kgs?\s+(?:bagasi\s+kabin|cabin\s+(?:baggage|bag))\b/i) ??
    text.match(/\b(?:cabin\s+(?:baggage|bag)|bagasi\s+kabin|hand\s+(?:baggage|luggage|carry))\s*[:\-]?\s*(\d{1,2})\s?kgs?\b/i);
  if (checked || cabin) {
    notes.push(`Baggage: ${[checked && `${checked[1]} kg checked`, cabin && `${cabin[1]} kg cabin`].filter(Boolean).join(", ")}`);
  }
  const ticketLabel = /(?:e-?ticket\s*(?:no\.?|number)|ticket\s*(?:no\.?|number)|nomor\s+tiket)/i;
  const eticket =
    labelled(raw, ticketLabel, /\d{3}-?\d{9,10}|\d{10,14}/, { lines: 8 }) ??
    // Table columns can come out of a PDF in any order, so the number may print before its label.
    (ticketLabel.test(text) ? (text.match(/(?<![\d-])(\d{3}-?\d{9,10})(?![\d-])/)?.[1] ?? null) : null);
  if (eticket) notes.push(`E-ticket no. ${eticket}`);
  const ota = OTA.find(([re]) => re.test(text))?.[1];
  if (ota) {
    const order = labelled(raw, /(?:booking\s*id|order\s*(?:id|no\.?|number)|itinerary\s*(?:id|no\.?|number)|no\.\s*pesanan|kode\s+pesanan)/i, /\d{6,14}/);
    notes.push(order ? `Booked via ${ota} (order ${order})` : `Booked via ${ota}`);
  }
  if (/check[\s-]?in\s+at\s+the\s+airport\s+counter/i.test(text)) notes.push("Check in at the airport counter (no online check-in).");
  return notes.length ? notes.join("\n") : null;
}

/** "Pekanbaru (PKU)" → "Pekanbaru": the place name printed right before an airport code. */
function nameBeforeCode(raw: string, code: string) {
  const m = raw.match(new RegExp(String.raw`([A-Za-z][A-Za-z .'\-]{1,40}?)\s*\(${code}\)`));
  const v = m?.[1].split(/\s{2,}/).pop()?.trim();
  return v && v.length > 1 ? v : null;
}

export function parseTicketText(input: string): Partial<TicketValues> {
  /** Keeps runs of spaces (column gaps) for label lookups. */
  const raw = input.replace(/\r/g, "");
  const text = raw.replace(/[ \t]+/g, " ");
  const upper = text.toUpperCase();
  const type = detectType(text);
  const result: Partial<TicketValues> = { type };

  // Airline PNR first (the code you check in with), then a generic booking code, then an agency order number.
  result.bookingRef =
    labelled(
      raw,
      /(?:airline\s+booking\s+code|kode\s+booking(?:\s+maskapai)?|\bpnr\b|booking\s*(?:reference|ref\.?|code)|record\s+locator|confirmation\s*(?:code|number|no\.?)?|reservation\s*(?:code|number|no\.?))/i,
      /(?=[A-Z0-9]*\d)[A-Z0-9]{5,8}|[A-Z]{6}/,
      { reject: NOT_A_CODE },
    ) ??
    labelled(raw, /(?:booking\s*(?:no\.?|number|id)|order\s*(?:id|no\.?|number)|no\.\s*pesanan)/i, /(?=[A-Z0-9]*\d)[A-Z0-9]{5,14}/) ??
    labelled(raw, /(?:ticket\s*(?:no\.?|number)|nomor\s+tiket)/i, /\d{10,14}/, { lines: 8 });

  const name =
    labelled(raw, /(?:passenger(?:\(s\))?(?:\s*name)?|name of passenger|nama\s+penumpang|travell?er(?:\s*name)?|guest\s*name)\b/i, new RegExp(PERSON), {
      lines: 6,
      reject: NOT_A_PERSON,
    }) ??
    // Passenger tables: "1. ROBY TANAMA"
    raw.match(/^\s*1\s?\.\s+((?:(?:MR|MRS|MS|MSTR|MISS)\.?\s+)?[A-Z][A-Z'.\-]+(?: [A-Z][A-Z'.\-/]+){1,4})\s*$/m)?.[1] ??
    null;
  result.passengerName = name ? stripHonorific(name) : null;
  result.seat = first(text, /\bseat\s*(?:no\.?|number)?\s*[:\-]?\s*(\d{1,3}[A-K]|[A-Z]?\d{1,3})\b/i);
  result.gate = first(text, /\bgate\s*[:\-]?\s*([A-Z]?\d{1,3}[A-Z]?)\b/i);
  result.terminal = first(text, /\bterminal\s*[:\-]?\s*([A-Z0-9]{1,3})\b/i);
  result.boardingGroup = first(text, /\b(?:boarding\s*)?(?:group|zone)\s*[:\-]?\s*([A-Z0-9]{1,3})\b/i);
  const cabin = first(text, /\b(premium econom(?:y|i)|economy|ekonomi|business|bisnis|first|utama)(?:\s*class|\s*kelas)?\b/i)?.toLowerCase();
  result.cabinClass = cabin
    ? ({ ekonomi: "Economy", "premium ekonomi": "Premium Economy", bisnis: "Business", utama: "First" }[cabin] ??
      cabin.replace(/\b\w/g, (c) => c.toUpperCase()))
    : null;
  result.deck = first(text, /\b(?:deck|cabin)\s*(?:no\.?)?\s*[:\-]?\s*([A-Z0-9\- ]{1,12}?)(?=\s{2,}|\n|$)/i);

  // Routes: "SIN → NRT", "SIN - NRT", "(SIN) ... (NRT)"
  const route =
    upper.match(/\b([A-Z]{3})\s*(?:→|->|–|—|-|>|✈|TO)\s*([A-Z]{3})\b/) ??
    (() => {
      const codes = [...upper.matchAll(/\(([A-Z]{3})\)/g)].map((m) => m[1]);
      return codes.length >= 2 ? [null, codes[0], codes[1]] : null;
    })();
  if (route && (type === "flight" || AIRPORTS[route[1]!] || AIRPORTS[route[2]!])) {
    result.origin = route[1];
    result.destination = route[2];
    result.originName = AIRPORTS[route[1]!] ?? nameBeforeCode(raw, route[1]!);
    result.destinationName = AIRPORTS[route[2]!] ?? nameBeforeCode(raw, route[2]!);
  } else {
    const from = first(text, /\b(?:from|departure port|departs? from|origin|depart(?:ure)?)\s*[:\-]\s*([A-Za-z][A-Za-z .'()\-]{1,40}?)(?=\s{2,}|\n|$|\s+to\b)/i);
    const to = first(text, /\b(?:to|arrival port|arrives? at|destination|arrival)\s*[:\-]\s*([A-Za-z][A-Za-z .'()\-]{1,40}?)(?=\s{2,}|\n|$)/i);
    if (from) result.originName = from;
    if (to) result.destinationName = to;
  }

  // Flight number: prefer a labelled one, else an airline-code-looking token.
  if (type === "flight") {
    const fn =
      upper.match(/\bFLIGHT\s*(?:NO\.?|NUMBER)?\s*[:\-]?\s*([A-Z0-9]{2})[\s-]?(\d{1,4})\b/) ??
      [...upper.matchAll(/\b([A-Z]{2}|[A-Z]\d|\d[A-Z])[\s-]?(\d{2,4})\b/g)].find((m) => AIRLINES[m[1]]);
    if (fn) {
      result.reference = `${fn[1]}${fn[2]}`;
      result.carrier = AIRLINES[fn[1]] ?? fn[1];
    }
  } else {
    result.reference = first(text, /\b(?:vessel|ship|boat|train(?:\s*no\.?)?|service|bus(?:\s*no\.?)?)\s*[:\-]\s*([A-Za-z0-9][A-Za-z0-9 \-]{1,30}?)(?=\s{2,}|\n|$)/i);
    result.carrier = first(text, /\b(?:operator|operated by|carrier|company)\s*[:\-]\s*([A-Za-z0-9][A-Za-z0-9 &.\-]{1,40}?)(?=\s{2,}|\n|$)/i);
  }

  // Dates & times: first date + first time after it = departure; next time = arrival.
  const dates = findDates(text);
  const times = findTimes(text);
  if (dates.length) {
    const d0 = dates[0];
    const t0 = times.find((t) => t.index > d0.index) ?? times[0];
    result.departureAt = t0 ? `${d0.date}T${t0.time}` : d0.date;
    const t1 = t0 && times.find((t) => t.index > t0.index && t.time !== t0.time);
    if (t1) {
      const d1 = dates.find((d) => d.index > t0!.index && d.index < t1.index) ?? d0;
      let arrivalDate = d1.date;
      if (d1 === d0 && t1.time < t0!.time) {
        const next = new Date(`${d0.date}T00:00:00Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        arrivalDate = next.toISOString().slice(0, 10);
      }
      result.arrivalAt = `${arrivalDate}T${t1.time}`;
    }
  }

  if (type === "flight") {
    // E-tickets print both airports' terminals; the one listed after the arrival airport isn't ours.
    if (result.destination && result.terminal) {
      const arrivalAt = text.search(new RegExp(String.raw`\(${result.destination}\)`));
      const dep = [...text.matchAll(/\bterminal\s*[:\-]?\s*([A-Z0-9]{1,3})\b/gi)].find((m) => arrivalAt < 0 || m.index! < arrivalAt);
      result.terminal = dep?.[1] ?? null;
    }
    result.notes = flightNotes(raw, text);
  }

  result.title = buildTitle(result, text);
  return Object.fromEntries(Object.entries(result).filter(([, v]) => v != null && v !== "")) as Partial<TicketValues>;
}

export function buildTitle(t: Partial<TicketValues>, fallbackText = "") {
  const route =
    t.origin && t.destination
      ? `${t.origin} → ${t.destination}`
      : t.originName && t.destinationName
        ? `${t.originName} → ${t.destinationName}`
        : null;
  if (t.reference && route) return `${t.reference} · ${route}`;
  if (route) return route;
  if (t.reference) return t.reference;
  const line = fallbackText.split("\n").map((l) => l.trim()).find((l) => l.length > 3 && l.length < 60);
  return line ?? "New ticket";
}
