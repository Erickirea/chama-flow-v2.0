import { HttpError, assertRole } from "./errors.js";
import {
  checkPin,
  createSession,
  deleteSession,
  getChama,
  getDb,
  getMember,
  getMemberByName,
  hashPin,
  listMembers,
  transaction,
} from "./db.js";
import {
  formatMoney,
  nextCycleStart,
  nextInRotation,
  parseISODate,
  todayISO,
  wasLateAtClose,
  wholeAmount,
} from "./logic.js";
import { buildState } from "./present.js";

export function login(name, pin) {
  const memberName = String(name || "").trim();
  const memberPin = String(pin || "").trim();
  if (!memberName || !memberPin) throw new HttpError(400, "Enter your name and PIN.");
  const member = getMemberByName(memberName);
  if (!member) throw new HttpError(401, "No member is named that.");
  if (!checkPin(memberPin, member.pinHash)) throw new HttpError(401, "That PIN does not match.");
  return { token: createSession(member.id), member };
}

export function logout(token) {
  deleteSession(token);
}

export function updateRules(actor, input) {
  assertRole(actor, "chair");
  const chama = getChama();
  const name = String(input.name || "").trim();
  if (name.length < 2 || name.length > 60) throw new HttpError(400, "Enter a group name between 2 and 60 characters.");
  const currency = String(input.currency || "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency) && !/^[A-Z]{2,8}$/.test(currency)) {
    throw new HttpError(400, "Use a short currency label such as KES.");
  }
  const amount = requiredAmount(input.contributionAmount, "Contribution");
  const frequency = input.frequency === "weekly" || input.frequency === "monthly" ? input.frequency : null;
  if (!frequency) throw new HttpError(400, "Choose weekly or monthly.");
  const grace = wholeAmount(input.graceDays, "Grace period");
  if (grace.error || grace.amount > 60) throw new HttpError(400, "Grace period must be a whole number of days from 0 to 60.");
  const penaltyType = input.penaltyType === "flat" || input.penaltyType === "percent" ? input.penaltyType : null;
  if (!penaltyType) throw new HttpError(400, "Choose a flat penalty or a percent penalty.");
  const penaltyValue = readPenalty(penaltyType, input.penaltyValue);
  const payoutRule = ["fixed", "random", "vote"].includes(input.payoutRule) ? input.payoutRule : null;
  if (!payoutRule) throw new HttpError(400, "Choose a payout rule.");
  const payoutPenalties = input.payoutPenalties === "include" ? "include" : input.payoutPenalties === "retain" ? "retain" : null;
  if (!payoutPenalties) throw new HttpError(400, "Choose what happens to penalties.");
  const anchor = parseISODate(input.anchorDate);
  if (!anchor) throw new HttpError(400, "Enter a valid first cycle date.");
  const cycleCount = getDb().prepare("SELECT COUNT(*) AS count FROM cycles").get().count;
  if (cycleCount > 0 && anchor !== chama.anchorDate) {
    throw new HttpError(400, "The first cycle date is already in the record, so it stays as history.");
  }
  getDb()
    .prepare(
      `UPDATE chama SET name = ?, currency = ?, contribution_amount = ?, frequency = ?, anchor_date = ?,
       grace_days = ?, penalty_type = ?, penalty_value = ?, payout_rule = ?, payout_penalties = ? WHERE id = 1`,
    )
    .run(name, currency, amount, frequency, anchor, grace.amount, penaltyType, penaltyValue, payoutRule, payoutPenalties);
}

export function addMember(actor, input) {
  assertRole(actor, "secretary");
  const name = cleanName(input.name);
  const pin = String(input.pin || "").trim();
  if (!/^\d{4}$/.test(pin)) throw new HttpError(400, "The PIN must be 4 digits.");
  if (getMemberByName(name)) throw new HttpError(400, `There is already a member named ${name}.`);
  const maxOrder = getDb().prepare("SELECT COALESCE(MAX(rotation_order), 0) AS maxOrder FROM members WHERE active = 1").get().maxOrder;
  getDb()
    .prepare(
      `INSERT INTO members (name, pin_hash, roles, active, rotation_order, received_round, joined_at)
       VALUES (?, ?, ?, 1, ?, 0, ?)`,
    )
    .run(name, hashPin(pin), JSON.stringify(["member"]), maxOrder + 1, todayISO());
}

export function setRoles(actor, memberId, roles) {
  assertRole(actor, "chair");
  const member = requireMember(memberId);
  const next = cleanRoles(roles);
  guardLastChair(member, next, member.active);
  getDb().prepare("UPDATE members SET roles = ? WHERE id = ?").run(JSON.stringify(next), member.id);
}

export function setActive(actor, memberId, active) {
  assertRole(actor, "secretary");
  const member = requireMember(memberId);
  if (active) {
    const maxOrder = getDb().prepare("SELECT COALESCE(MAX(rotation_order), 0) AS maxOrder FROM members WHERE active = 1").get().maxOrder;
    getDb().prepare("UPDATE members SET active = 1, rotation_order = ? WHERE id = ?").run(maxOrder + 1, member.id);
    return;
  }
  if (!member.active) throw new HttpError(400, "This member is already inactive.");
  guardLastChair(member, member.roles, false);
  getDb().prepare("UPDATE members SET active = 0 WHERE id = ?").run(member.id);
}

export function deleteMember(actor, memberId) {
  assertRole(actor, "secretary");
  const member = requireMember(memberId);
  const database = getDb();
  const checks = [
    ["contributions", "member_id"],
    ["penalties", "member_id"],
    ["votes", "voter_id"],
    ["votes", "candidate_id"],
    ["cycle_members", "member_id"],
    ["notes", "author_id"],
  ];
  for (const [table, column] of checks) {
    const row = database.prepare(`SELECT 1 AS found FROM ${table} WHERE ${column} = ? LIMIT 1`).get(member.id);
    if (row) throw new HttpError(400, "This member has records in the chama. Deactivate them instead.");
  }
  const received = database.prepare("SELECT 1 AS found FROM cycles WHERE recipient_member_id = ? OR proposed_member_id = ? OR override_member_id = ? LIMIT 1").get(member.id, member.id, member.id);
  if (received) throw new HttpError(400, "This member has records in the chama. Deactivate them instead.");
  transaction(() => {
    database.prepare("DELETE FROM sessions WHERE member_id = ?").run(member.id);
    database.prepare("DELETE FROM members WHERE id = ?").run(member.id);
  });
}

export function reorderMembers(actor, ids) {
  assertRole(actor, "secretary");
  if (!Array.isArray(ids) || ids.some((id) => !Number.isInteger(id))) {
    throw new HttpError(400, "The rotation order is not valid.");
  }
  const active = listMembers().filter((member) => member.active);
  if (ids.length !== active.length || new Set(ids).size !== ids.length) {
    throw new HttpError(400, "Include each active member once.");
  }
  const known = new Set(active.map((member) => member.id));
  if (ids.some((id) => !known.has(id))) throw new HttpError(400, "Include each active member once.");
  transaction(() => {
    const update = getDb().prepare("UPDATE members SET rotation_order = ? WHERE id = ?");
    ids.forEach((id, index) => update.run(index + 1, id));
  });
}

export function addNote(actor, input) {
  assertRole(actor, "secretary");
  const body = String(input.body || "").trim();
  if (body.length < 2 || body.length > 1000) throw new HttpError(400, "Write a note between 2 and 1000 characters.");
  const meetingDate = parseISODate(input.meetingDate);
  if (!meetingDate) throw new HttpError(400, "Enter the meeting date.");
  if (meetingDate > todayISO()) throw new HttpError(400, "The meeting date cannot be in the future.");
  getDb().prepare("INSERT INTO notes (body, meeting_date, author_id, created_at) VALUES (?, ?, ?, ?)").run(
    body,
    meetingDate,
    actor.id,
    new Date().toISOString(),
  );
}

export function openCycle(actor) {
  assertRole(actor, "chair");
  transaction(() => {
    const database = getDb();
    if (database.prepare("SELECT id FROM cycles WHERE status = 'open'").get()) {
      throw new HttpError(400, "A cycle is already open. Close it before starting another.");
    }
    const active = listMembers().filter((member) => member.active);
    if (active.length === 0) throw new HttpError(400, "Add an active member before opening a cycle.");
    const chama = getChama();
    const last = database.prepare("SELECT start_date FROM cycles ORDER BY number DESC LIMIT 1").get();
    const number = (database.prepare("SELECT COALESCE(MAX(number), 0) AS n FROM cycles").get().n || 0) + 1;
    let round = chama.roundNumber;
    let proposed = null;
    let note = "";
    if (chama.payoutRule === "fixed") {
      const pick = nextInRotation(active, round);
      if (pick.restarted) {
        round = pick.round;
        database.prepare("UPDATE chama SET round_number = ? WHERE id = 1").run(round);
      }
      proposed = pick.member.id;
      note = pick.restarted
        ? `${pick.member.name} receives first as the rotation starts again.`
        : `${pick.member.name} is next in the rotation.`;
    } else if (chama.payoutRule === "random") {
      note = "Draw a name from members who have fully paid and have not received yet this round.";
    } else {
      note = "Members vote. The chair confirms the winner. Only a fully paid member can receive the pot.";
    }
    const start = nextCycleStart(chama.frequency, last?.start_date || null, chama.anchorDate);
    const created = database
      .prepare(
        `INSERT INTO cycles (
          number, status, start_date, due_date, payout_rule, contribution_amount, grace_days,
          penalty_type, penalty_value, payout_penalties, round_number, proposed_member_id, proposal_note, opened_at
        ) VALUES (?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        number,
        start,
        start,
        chama.payoutRule,
        chama.contributionAmount,
        chama.graceDays,
        chama.penaltyType,
        chama.penaltyValue,
        chama.payoutPenalties,
        round,
        proposed,
        note,
        new Date().toISOString(),
      );
    const link = database.prepare("INSERT INTO cycle_members (cycle_id, member_id, rotation_order) VALUES (?, ?, ?)");
    for (const member of active) link.run(Number(created.lastInsertRowid), member.id, member.rotationOrder);
  });
}

export function addContribution(actor, cycleId, input) {
  assertRole(actor, "treasurer");
  const cycle = requireOpenCycle(cycleId);
  const member = requireCycleMember(cycle.id, input.memberId);
  const amount = requiredAmount(input.amount, "Amount");
  const paidOn = parseISODate(input.paidOn);
  if (!paidOn) throw new HttpError(400, "Enter the date of the payment.");
  if (paidOn > todayISO()) throw new HttpError(400, "The payment date cannot be in the future.");
  const method = input.method === "mpesa" ? "mpesa" : input.method === "cash" ? "cash" : null;
  if (!method) throw new HttpError(400, "Choose cash or M-Pesa.");
  let reference = null;
  if (method === "mpesa") {
    reference = String(input.reference || "").trim();
    if (reference.length < 3 || reference.length > 40) {
      throw new HttpError(400, "Enter the M-Pesa reference (3 to 40 characters).");
    }
  }
  const paid = sumPaid(cycle.id, member.id);
  const remaining = cycle.contribution_amount - paid;
  if (remaining <= 0) throw new HttpError(400, `${member.name} has already paid in full.`);
  if (amount > remaining) {
    throw new HttpError(400, `${member.name} has ${formatMoney(getChama().currency, remaining)} left to pay. Enter that amount or less.`);
  }
  getDb()
    .prepare(
      `INSERT INTO contributions (cycle_id, member_id, amount, paid_on, method, reference, recorded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(cycle.id, member.id, amount, paidOn, method, reference, actor.id, new Date().toISOString());
}

export function deleteContribution(actor, cycleId, contributionId) {
  assertRole(actor, "treasurer");
  requireOpenCycle(cycleId);
  const row = getDb().prepare("SELECT id FROM contributions WHERE id = ? AND cycle_id = ?").get(contributionId, cycleId);
  if (!row) throw new HttpError(404, "That payment was not found.");
  getDb().prepare("DELETE FROM contributions WHERE id = ?").run(contributionId);
}

export function addPenalty(actor, cycleId, input) {
  assertRole(actor, "treasurer");
  const cycle = requireOpenCycle(cycleId);
  const member = requireCycleMember(cycle.id, input.memberId);
  const amount = requiredAmount(input.amount, "Penalty");
  const note = String(input.note || "").trim();
  if (note.length < 3) throw new HttpError(400, "Write a short reason for the penalty.");
  getDb()
    .prepare(
      `INSERT INTO penalties (cycle_id, member_id, amount, note, auto, applied_by, applied_on) VALUES (?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(cycle.id, member.id, amount, note, actor.id, todayISO());
}

export function deletePenalty(actor, cycleId, penaltyId) {
  assertRole(actor, "treasurer");
  requireOpenCycle(cycleId);
  const row = getDb().prepare("SELECT id FROM penalties WHERE id = ? AND cycle_id = ?").get(penaltyId, cycleId);
  if (!row) throw new HttpError(404, "That penalty was not found.");
  getDb().prepare("DELETE FROM penalties WHERE id = ?").run(penaltyId);
}

export function applyLatePenalties(actor, cycleId) {
  assertRole(actor, "treasurer");
  transaction(() => {
    const open = currentOpen(actor.id, cycleId);
    if (open.latePenaltyAmount <= 0) throw new HttpError(400, "The late penalty in the rules is zero, so there is nothing to add.");
    const targets = open.rows.filter((row) => row.status === "late" && !row.hasAutoPenalty);
    if (targets.length === 0) throw new HttpError(400, "Nobody is due a new late penalty.");
    const insert = getDb().prepare(
      `INSERT INTO penalties (cycle_id, member_id, amount, note, auto, applied_by, applied_on) VALUES (?, ?, ?, ?, 1, ?, ?)`,
    );
    for (const row of targets) {
      insert.run(open.id, row.memberId, open.latePenaltyAmount, "Late contribution, after the grace period.", actor.id, todayISO());
    }
  });
}

export function drawRecipient(actor, cycleId) {
  assertRole(actor, "chair");
  transaction(() => {
    const cycle = requireOpenCycle(cycleId);
    if (cycle.payout_rule !== "random") throw new HttpError(400, "This cycle does not use a random draw.");
    const open = currentOpen(actor.id, cycleId);
    const pool = open.rows.filter((row) => row.fullyPaid && row.receivedRound < open.roundNumber);
    if (pool.length === 0) {
      throw new HttpError(400, "Nobody can be drawn yet. A member must be fully paid, and must not have already received this round.");
    }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    getDb()
      .prepare("UPDATE cycles SET proposed_member_id = ?, proposal_note = ? WHERE id = ?")
      .run(pick.memberId, `${pick.name} was drawn from ${pool.length} fully paid member${pool.length === 1 ? "" : "s"}.`, cycle.id);
  });
}

export function castVote(actor, cycleId, candidateId) {
  if (!actor.active) throw new HttpError(403, "Your membership is not active, so you cannot vote.");
  transaction(() => {
    const cycle = requireOpenCycle(cycleId);
    if (cycle.payout_rule !== "vote") throw new HttpError(400, "This cycle does not use a vote.");
    requireCycleMember(cycle.id, actor.id);
    const open = currentOpen(actor.id, cycleId);
    const candidate = open.rows.find((row) => row.memberId === Number(candidateId));
    if (!candidate || !candidate.fullyPaid || candidate.receivedRound >= open.roundNumber) {
      throw new HttpError(400, "You can only vote for a fully paid member who has not received this round.");
    }
    getDb()
      .prepare(
        `INSERT INTO votes (cycle_id, voter_id, candidate_id, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(cycle_id, voter_id) DO UPDATE SET candidate_id = excluded.candidate_id, created_at = excluded.created_at`,
      )
      .run(cycle.id, actor.id, candidate.memberId, new Date().toISOString());
  });
}

export function confirmVote(actor, cycleId, memberId) {
  assertRole(actor, "chair");
  transaction(() => {
    const cycle = requireOpenCycle(cycleId);
    if (cycle.payout_rule !== "vote") throw new HttpError(400, "This cycle does not use a vote.");
    const open = currentOpen(actor.id, cycleId);
    const candidate = open.rows.find((row) => row.memberId === Number(memberId));
    if (!candidate || !candidate.fullyPaid || candidate.receivedRound >= open.roundNumber) {
      throw new HttpError(400, "The chair can only confirm a fully paid member who has not received this round.");
    }
    getDb()
      .prepare("UPDATE cycles SET proposed_member_id = ?, proposal_note = ? WHERE id = ?")
      .run(candidate.memberId, `The chair confirmed ${candidate.name} after the vote.`, cycle.id);
  });
}

export function overrideRecipient(actor, cycleId, memberId, reason) {
  assertRole(actor, "chair");
  const cycle = requireOpenCycle(cycleId);
  const member = requireCycleMember(cycle.id, memberId);
  const text = String(reason || "").trim();
  if (text.length < 5) throw new HttpError(400, "Write a short reason for the change (at least 5 characters).");
  getDb()
    .prepare("UPDATE cycles SET override_member_id = ?, override_reason = ? WHERE id = ?")
    .run(member.id, text, cycle.id);
}

export function clearOverride(actor, cycleId) {
  assertRole(actor, "chair");
  requireOpenCycle(cycleId);
  getDb().prepare("UPDATE cycles SET override_member_id = NULL, override_reason = NULL WHERE id = ?").run(cycleId);
}

export function closeCycle(actor, cycleId, input) {
  if (!actor.active) throw new HttpError(403, "Your membership is not active, so you cannot change records.");
  if (!actor.roles.includes("chair") && !actor.roles.includes("treasurer")) {
    throw new HttpError(403, "Only the chair or the treasurer can close a cycle.");
  }
  transaction(() => {
    requireOpenCycle(cycleId);
    const open = currentOpen(actor.id, cycleId);
    const recipient = open.effectiveRecipient;
    if (!recipient) throw new HttpError(400, "Choose who receives the pot before closing the cycle.");
    const recipientRow = open.rows.find((row) => row.memberId === recipient.id);
    if (!recipientRow) throw new HttpError(400, "The recipient is not in this cycle.");
    const owing = open.rows.filter((row) => !row.fullyPaid);
    const reason = String(input?.reason || "").trim();
    if (!recipientRow.fullyPaid && !(open.override && open.override.id === recipient.id && actor.roles.includes("chair"))) {
      throw new HttpError(400, `${recipient.name} has not fully paid. The chair can name a different recipient and must record a reason.`);
    }
    if (owing.length > 0) {
      if (!actor.roles.includes("chair")) {
        throw new HttpError(400, "Every member needs to be paid before the treasurer can close the cycle. The chair can close it with a written reason.");
      }
      if (reason.length < 5) throw new HttpError(400, "Write a short reason for closing while someone still owes.");
    }
    const payoutDate = parseISODate(input?.payoutDate);
    if (!payoutDate) throw new HttpError(400, "Enter the payout date.");
    if (payoutDate > todayISO()) throw new HttpError(400, "The payout date cannot be in the future.");

    const database = getDb();
    const markLate = database.prepare("UPDATE cycle_members SET was_late = ? WHERE cycle_id = ? AND member_id = ?");
    for (const row of open.rows) {
      const contributions = open.contributions
        .filter((item) => item.memberId === row.memberId)
        .map((item) => ({ id: item.id, amount: item.amount, paidOn: item.paidOn }));
      const late = wasLateAtClose({
        paid: row.paid,
        due: open.contributionAmount,
        contributions,
        graceEnds: open.graceEnds,
        today: todayISO(),
      });
      markLate.run(late ? 1 : 0, open.id, row.memberId);
    }
    const closed = database
      .prepare(
        `UPDATE cycles SET status = 'closed', recipient_member_id = ?, payout_amount = ?, payout_date = ?,
         penalties_retained = ?, close_reason = ?, closed_at = ? WHERE id = ? AND status = 'open'`,
      )
      .run(
        recipient.id,
        open.payoutPreview.payout,
        payoutDate,
        open.payoutPreview.retained,
        owing.length > 0 ? reason : null,
        new Date().toISOString(),
        open.id,
      );
    if (closed.changes !== 1) throw new HttpError(400, "This cycle is already closed.");
    database
      .prepare("UPDATE members SET received_round = ? WHERE id = ? AND received_round < ?")
      .run(open.roundNumber, recipient.id, open.roundNumber);
    const active = listMembers().filter((member) => member.active);
    const round = getChama().roundNumber;
    if (active.length > 0 && active.every((member) => member.receivedRound >= round)) {
      database.prepare("UPDATE chama SET round_number = round_number + 1 WHERE id = 1").run();
    }
  });
}

function currentOpen(actorId, cycleId) {
  const state = buildState(actorId);
  if (!state.openCycle || state.openCycle.id !== Number(cycleId)) {
    throw new HttpError(400, "This cycle is already closed.");
  }
  return state.openCycle;
}

function requireOpenCycle(cycleId) {
  const cycle = getDb().prepare("SELECT * FROM cycles WHERE id = ?").get(Number(cycleId));
  if (!cycle) throw new HttpError(404, "That cycle was not found.");
  if (cycle.status !== "open") throw new HttpError(400, "This cycle is already closed.");
  return cycle;
}

function requireMember(memberId) {
  const member = getMember(Number(memberId));
  if (!member) throw new HttpError(404, "That member was not found.");
  return member;
}

function requireCycleMember(cycleId, memberId) {
  const member = requireMember(memberId);
  const enrolled = getDb().prepare("SELECT 1 AS found FROM cycle_members WHERE cycle_id = ? AND member_id = ?").get(cycleId, member.id);
  if (!enrolled) throw new HttpError(400, `${member.name} is not in this cycle.`);
  return member;
}

function sumPaid(cycleId, memberId) {
  return getDb().prepare("SELECT COALESCE(SUM(amount), 0) AS paid FROM contributions WHERE cycle_id = ? AND member_id = ?").get(cycleId, memberId).paid;
}

function requiredAmount(value, label) {
  const parsed = wholeAmount(value, label);
  if (parsed.error) throw new HttpError(400, parsed.error);
  if (parsed.amount <= 0) throw new HttpError(400, `${label} must be more than zero.`);
  return parsed.amount;
}

function readPenalty(type, value) {
  if (typeof value === "string" && value.trim() !== "") value = Number(value);
  if (typeof value !== "number" || Number.isNaN(value) || value < 0) {
    throw new HttpError(400, "The penalty cannot be negative.");
  }
  if (type === "flat") {
    if (!Number.isInteger(value)) throw new HttpError(400, "A flat penalty must be a whole amount.");
    return value;
  }
  if (value > 100) throw new HttpError(400, "A percent penalty cannot be more than 100.");
  return Math.round(value * 100) / 100;
}

function cleanName(value) {
  const name = String(value || "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 48 || !/^[\p{L}][\p{L}\s.'-]*$/u.test(name)) {
    throw new HttpError(400, "Enter the member's name, using letters, spaces, apostrophes, or hyphens.");
  }
  return name;
}

function cleanRoles(roles) {
  const allowed = new Set(["chair", "treasurer", "secretary", "member"]);
  if (!Array.isArray(roles)) throw new HttpError(400, "Choose at least the member role.");
  const next = [...new Set(roles.filter((role) => allowed.has(role)))];
  if (!next.includes("member")) next.push("member");
  return next;
}

function guardLastChair(member, nextRoles, willBeActive) {
  const keepsChair = willBeActive && nextRoles.includes("chair");
  if (keepsChair) return;
  const others = listMembers().filter((item) => item.id !== member.id && item.active && item.roles.includes("chair"));
  if (others.length === 0) throw new HttpError(400, "The group needs an active chair.");
}
