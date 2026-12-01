export function isoFromDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function todayISO(now = new Date()) {
  return isoFromDate(now);
}

export function parseISODate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return value;
}

export function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  date.setDate(date.getDate() + days);
  return isoFromDate(date);
}

export function addMonths(iso, months) {
  const [y, m, d] = iso.split("-").map(Number);
  const first = new Date(y, m - 1 + months, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  first.setDate(Math.min(d, last));
  return isoFromDate(first);
}

export function formatMoney(currency, amount) {
  const rounded = Math.round(Number(amount) || 0);
  const body = String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${currency} ${rounded < 0 ? "-" : ""}${body}`;
}

export function formatDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d} ${months[m - 1]} ${y}`;
}

export function paymentStatus({ paid, due, today, graceEnds }) {
  if (due > 0 && paid >= due) return "paid";
  if (today > graceEnds) return "late";
  if (paid > 0) return "partial";
  return "unpaid";
}

export function penaltyCharge({ penaltyType, penaltyValue, contributionAmount }) {
  if (penaltyType === "percent") {
    return Math.max(0, Math.round((contributionAmount * Number(penaltyValue)) / 100));
  }
  return Math.max(0, Math.round(Number(penaltyValue)));
}

export function payoutFigures({ collected, penalties, payoutPenalties }) {
  const safeCollected = Math.max(0, Math.round(collected));
  const safePenalties = Math.max(0, Math.round(penalties));
  if (payoutPenalties === "include") {
    return { payout: safeCollected + safePenalties, retained: 0 };
  }
  return { payout: safeCollected, retained: safePenalties };
}

export function nextInRotation(members, roundNumber) {
  const ordered = [...members].sort((a, b) => a.rotationOrder - b.rotationOrder || a.id - b.id);
  if (ordered.length === 0) return { member: null, round: roundNumber, restarted: false };
  const waiting = ordered.filter((member) => member.receivedRound < roundNumber);
  if (waiting.length === 0) {
    return { member: ordered[0], round: roundNumber + 1, restarted: true };
  }
  return { member: waiting[0], round: roundNumber, restarted: false };
}

export function queuePlacement(members, roundNumber, memberId) {
  const ordered = [...members].sort((a, b) => a.rotationOrder - b.rotationOrder || a.id - b.id);
  const waiting = ordered.filter((member) => member.receivedRound < roundNumber);
  const front = waiting.length > 0 ? waiting : ordered;
  let index = front.findIndex((member) => member.id === memberId);
  if (index === -1) {
    const already = ordered.filter((member) => member.receivedRound >= roundNumber);
    const later = already.findIndex((member) => member.id === memberId);
    index = front.length + (later === -1 ? ordered.length : later);
  }
  return { position: index + 1, ahead: index, total: ordered.length };
}

export function shiftDate(iso, amount, frequency) {
  return frequency === "weekly" ? addDays(iso, amount * 7) : addMonths(iso, amount);
}

export function nextCycleStart(frequency, lastStart, anchorDate) {
  if (!lastStart) return anchorDate;
  return shiftDate(lastStart, 1, frequency);
}

export function completionDate(contributions, due) {
  const sorted = [...contributions].sort((a, b) => a.paidOn.localeCompare(b.paidOn) || a.id - b.id);
  let running = 0;
  for (const contribution of sorted) {
    running += contribution.amount;
    if (running >= due) return contribution.paidOn;
  }
  return null;
}

export function wasLateAtClose({ paid, due, contributions, graceEnds, today }) {
  if (paid < due) return today > graceEnds;
  const doneOn = completionDate(contributions, due);
  return Boolean(doneOn && doneOn > graceEnds);
}

export function wholeAmount(value, label = "Amount") {
  if (typeof value === "string" && value.trim() !== "") value = Number(value);
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return { error: `${label} must be a whole number.` };
  }
  if (value < 0) return { error: `${label} cannot be negative.` };
  return { amount: value };
}
