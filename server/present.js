import { getChama, getDb, getMember, listMembers } from "./db.js";
import {
  addDays,
  nextCycleStart,
  nextInRotation,
  paymentStatus,
  payoutFigures,
  penaltyCharge,
  queuePlacement,
  shiftDate,
  todayISO,
} from "./logic.js";

export function buildState(memberId) {
  const today = todayISO();
  const chama = getChama();
  const members = listMembers();
  const me = members.find((member) => member.id === memberId);
  const active = members.filter((member) => member.active);
  const cycles = loadCycles(today, members);
  const openCycle = cycles.find((cycle) => cycle.status === "open") || null;
  const history = cycles.filter((cycle) => cycle.status === "closed").sort((a, b) => b.number - a.number);
  const groupFund = history.reduce((sum, cycle) => sum + (cycle.penaltiesRetained || 0), 0);
  const lastStart = cycles.length ? cycles[cycles.length - 1].startDate : null;
  const nextStart = nextCycleStart(chama.frequency, lastStart, chama.anchorDate);
  const previewPick = nextInRotation(
    active.map((member) => ({ id: member.id, name: member.name, rotationOrder: member.rotationOrder, receivedRound: member.receivedRound })),
    chama.roundNumber,
  );

  const nextRecipient = openCycle
    ? describeOpenRecipient(openCycle)
    : describeUpcoming(chama, previewPick);

  const nextCyclePreview = openCycle
    ? null
    : {
        startDate: nextStart,
        dueDate: nextStart,
        expected: active.length * chama.contributionAmount,
        memberCount: active.length,
        recipientName: previewPick.member && chama.payoutRule === "fixed" ? previewPick.member.name : null,
        detail: nextRecipient.detail,
      };

  const withQueue = members.map((member) => {
    if (!member.active) {
      return { ...publicMember(member), queuePosition: null, queueTotal: active.length, receivedThisRound: false, inOpenCycle: false };
    }
    const place = queuePlacement(
      active.map((item) => ({ id: item.id, rotationOrder: item.rotationOrder, receivedRound: item.receivedRound })),
      chama.roundNumber,
      member.id,
    );
    return {
      ...publicMember(member),
      queuePosition: place.position,
      queueTotal: place.total,
      receivedThisRound: member.receivedRound >= chama.roundNumber,
      inOpenCycle: Boolean(openCycle?.rows.some((row) => row.memberId === member.id)),
    };
  });

  return {
    today,
    me: {
      id: me.id,
      name: me.name,
      roles: me.roles,
      active: me.active,
    },
    chama: publicChama(chama),
    members: withQueue,
    openCycle,
    history,
    nextRecipient,
    nextCyclePreview,
    groupFund,
    myStatus: buildMyStatus({ me, chama, active, openCycle, history, today, nextStart }),
    notes: loadNotes(),
  };
}

function publicMember(member) {
  return {
    id: member.id,
    name: member.name,
    roles: member.roles,
    active: member.active,
    rotationOrder: member.rotationOrder,
    receivedRound: member.receivedRound,
    joinedAt: member.joinedAt,
  };
}

function publicChama(chama) {
  return {
    name: chama.name,
    currency: chama.currency,
    contributionAmount: chama.contributionAmount,
    frequency: chama.frequency,
    anchorDate: chama.anchorDate,
    graceDays: chama.graceDays,
    penaltyType: chama.penaltyType,
    penaltyValue: chama.penaltyValue,
    payoutRule: chama.payoutRule,
    payoutPenalties: chama.payoutPenalties,
    roundNumber: chama.roundNumber,
  };
}

function describeOpenRecipient(cycle) {
  if (cycle.override) {
    return {
      id: cycle.override.id,
      name: cycle.override.name,
      detail: `The chair set ${cycle.override.name} to receive this pot. Reason: ${cycle.override.reason}`,
    };
  }
  if (cycle.proposed) {
    return { id: cycle.proposed.id, name: cycle.proposed.name, detail: cycle.proposalNote };
  }
  return { id: null, name: null, detail: cycle.proposalNote };
}

function describeUpcoming(chama, pick) {
  if (chama.payoutRule === "random") {
    return { id: null, name: null, detail: "The next recipient will be drawn from members who have fully paid and have not received this round." };
  }
  if (chama.payoutRule === "vote") {
    return { id: null, name: null, detail: "The next recipient will be chosen by a vote. Only a fully paid member can win." };
  }
  if (!pick.member) return { id: null, name: null, detail: "Add an active member to start the rotation." };
  return {
    id: pick.member.id,
    name: pick.member.name,
    detail: pick.restarted ? "Everyone active has received this round. The order starts again." : "Next in the fixed rotation.",
  };
}

function buildMyStatus({ me, chama, active, openCycle, history, today, nextStart }) {
  const row = openCycle?.rows.find((item) => item.memberId === me.id) || null;
  const due = row ? openCycle.contributionAmount : chama.contributionAmount;
  const paid = row ? row.paid : 0;
  const memberView = active.find((item) => item.id === me.id);
  let queuePosition = null;
  let ahead = null;
  let queueTotal = active.length;
  if (memberView) {
    const place = queuePlacement(
      active.map((item) => ({ id: item.id, rotationOrder: item.rotationOrder, receivedRound: item.receivedRound })),
      chama.roundNumber,
      me.id,
    );
    queuePosition = place.position;
    ahead = place.ahead;
    queueTotal = place.total;
  }
  const isCurrentRecipient = Boolean(openCycle?.effectiveRecipient && openCycle.effectiveRecipient.id === me.id);
  let estimatedDate = null;
  let estimateNote = "You are not in the active rotation.";
  if (memberView && ahead !== null) {
    const base = openCycle ? openCycle.startDate : nextStart;
    estimatedDate = shiftDate(base, ahead, chama.frequency);
    if (isCurrentRecipient) {
      estimateNote = "This cycle is your turn.";
    } else if (chama.payoutRule === "random") {
      estimateNote = "A draw decides the recipient. This date follows the rotation list, so treat it as a guide.";
    } else if (chama.payoutRule === "vote") {
      estimateNote = "A vote decides the recipient. This date follows the rotation list, so treat it as a guide.";
    } else if (ahead === 0) {
      estimateNote = openCycle ? "You are next after the current recipient is paid." : "You are next when a cycle is opened.";
    } else {
      const unit = chama.frequency === "weekly" ? "week" : "month";
      estimateNote = `About ${ahead} ${unit}${ahead === 1 ? "" : "s"} after ${openCycle ? "this meeting" : "the next meeting"}, if the order stays the same.`;
    }
  }
  const payouts = history
    .filter((cycle) => cycle.recipient && cycle.recipient.id === me.id)
    .map((cycle) => ({
      cycleNumber: cycle.number,
      date: cycle.payoutDate,
      amount: cycle.payoutAmount,
    }));

  return {
    inCycle: Boolean(row),
    contributionAmount: due,
    paid,
    balance: row ? row.balance : 0,
    penalties: row ? row.penalties : 0,
    status: row ? row.status : me.active ? "no-cycle" : "inactive",
    queuePosition,
    queueTotal,
    ahead,
    estimatedDate,
    estimateNote,
    isCurrentRecipient,
    payouts,
    asOf: today,
  };
}

function loadNotes() {
  return getDb()
    .prepare(
      `SELECT notes.id, notes.body, notes.meeting_date AS meetingDate, notes.author_id AS authorId, members.name AS authorName
       FROM notes JOIN members ON members.id = notes.author_id
       ORDER BY notes.meeting_date DESC, notes.id DESC`,
    )
    .all();
}

function loadCycles(today, members) {
  const database = getDb();
  const cycles = database.prepare("SELECT * FROM cycles ORDER BY number").all();
  return cycles.map((cycle) => presentCycle(cycle, today, members, database));
}

function presentCycle(cycle, today, members, database) {
  const byId = Object.fromEntries(members.map((member) => [member.id, member]));
  const enrolled = database
    .prepare("SELECT member_id, rotation_order, was_late FROM cycle_members WHERE cycle_id = ? ORDER BY rotation_order")
    .all(cycle.id);
  const contributions = database
    .prepare(
      `SELECT contributions.*, payer.name AS member_name, recorder.name AS recorder_name
       FROM contributions
       JOIN members payer ON payer.id = contributions.member_id
       JOIN members recorder ON recorder.id = contributions.recorded_by
       WHERE contributions.cycle_id = ?
       ORDER BY contributions.paid_on, contributions.id`,
    )
    .all(cycle.id)
    .map((row) => ({
      id: row.id,
      memberId: row.member_id,
      memberName: row.member_name,
      amount: row.amount,
      paidOn: row.paid_on,
      method: row.method,
      reference: row.reference,
      recordedBy: row.recorded_by,
      recordedByName: row.recorder_name,
    }));
  const penalties = database
    .prepare(
      `SELECT penalties.*, members.name AS member_name
       FROM penalties JOIN members ON members.id = penalties.member_id
       WHERE penalties.cycle_id = ?
       ORDER BY penalties.applied_on, penalties.id`,
    )
    .all(cycle.id)
    .map((row) => ({
      id: row.id,
      memberId: row.member_id,
      memberName: row.member_name,
      amount: row.amount,
      note: row.note,
      appliedOn: row.applied_on,
      auto: Boolean(row.auto),
    }));
  const votes = database
    .prepare(
      `SELECT votes.voter_id, votes.candidate_id, voter.name AS voter_name, candidate.name AS candidate_name
       FROM votes
       JOIN members voter ON voter.id = votes.voter_id
       JOIN members candidate ON candidate.id = votes.candidate_id
       WHERE votes.cycle_id = ?`,
    )
    .all(cycle.id)
    .map((row) => ({
      voterId: row.voter_id,
      voterName: row.voter_name,
      candidateId: row.candidate_id,
      candidateName: row.candidate_name,
    }));

  const graceEnds = addDays(cycle.due_date, cycle.grace_days);
  const rows = enrolled.map((entry) => {
    const member = byId[entry.member_id] || getMember(entry.member_id);
    const paid = contributions.filter((item) => item.memberId === entry.member_id).reduce((sum, item) => sum + item.amount, 0);
    const penaltyTotal = penalties.filter((item) => item.memberId === entry.member_id).reduce((sum, item) => sum + item.amount, 0);
    const liveStatus = paymentStatus({ paid, due: cycle.contribution_amount, today, graceEnds });
    const wasLate = cycle.status === "closed" ? Boolean(entry.was_late) : liveStatus === "late";
    let status = liveStatus;
    if (cycle.status === "closed") {
      if (paid >= cycle.contribution_amount) status = "paid";
      else if (wasLate) status = "late";
      else status = paid > 0 ? "partial" : "unpaid";
    }
    return {
      memberId: entry.member_id,
      name: member?.name || "Former member",
      active: Boolean(member?.active),
      rotationOrder: entry.rotation_order,
      receivedRound: member?.receivedRound ?? 0,
      paid,
      penalties: penaltyTotal,
      balance: Math.max(0, cycle.contribution_amount - paid),
      status,
      wasLate,
      fullyPaid: paid >= cycle.contribution_amount,
      hasAutoPenalty: penalties.some((item) => item.memberId === entry.member_id && item.auto),
    };
  });

  const collected = rows.reduce((sum, row) => sum + row.paid, 0);
  const penaltiesTotal = rows.reduce((sum, row) => sum + row.penalties, 0);
  const expected = rows.length * cycle.contribution_amount;
  const preview = payoutFigures({
    collected,
    penalties: penaltiesTotal,
    payoutPenalties: cycle.payout_penalties,
  });
  const nameOf = (id) => (id ? byId[id]?.name || getMember(id)?.name || null : null);
  const proposed = cycle.proposed_member_id ? { id: cycle.proposed_member_id, name: nameOf(cycle.proposed_member_id) } : null;
  const override = cycle.override_member_id
    ? { id: cycle.override_member_id, name: nameOf(cycle.override_member_id), reason: cycle.override_reason }
    : null;
  const recipient = cycle.recipient_member_id ? { id: cycle.recipient_member_id, name: nameOf(cycle.recipient_member_id) } : null;
  const effectiveRecipient = override || proposed;
  const recipientRow = effectiveRecipient ? rows.find((row) => row.memberId === effectiveRecipient.id) : null;

  const tallyMap = new Map(rows.map((row) => [row.memberId, { memberId: row.memberId, name: row.name, votes: 0, eligible: eligibleRow(row, cycle.round_number) }]));
  for (const vote of votes) {
    const slot = tallyMap.get(vote.candidateId);
    if (slot) slot.votes += 1;
  }

  return {
    id: cycle.id,
    number: cycle.number,
    status: cycle.status,
    startDate: cycle.start_date,
    dueDate: cycle.due_date,
    graceEnds,
    payoutRule: cycle.payout_rule,
    contributionAmount: cycle.contribution_amount,
    graceDays: cycle.grace_days,
    penaltyType: cycle.penalty_type,
    penaltyValue: cycle.penalty_value,
    payoutPenalties: cycle.payout_penalties,
    latePenaltyAmount: penaltyCharge(cycleToCharge(cycle)),
    roundNumber: cycle.round_number,
    proposalNote: cycle.proposal_note,
    proposed,
    override,
    recipient,
    effectiveRecipient,
    payoutAmount: cycle.status === "closed" ? cycle.payout_amount : preview.payout,
    payoutDate: cycle.payout_date,
    expected,
    collected,
    penaltiesTotal,
    penaltiesRetained: cycle.status === "closed" ? cycle.penalties_retained : preview.retained,
    payoutPreview: preview,
    closeReason: cycle.close_reason,
    everyonePaid: rows.length > 0 && rows.every((row) => row.fullyPaid),
    recipientEligible: Boolean(recipientRow?.fullyPaid),
    rows,
    contributions,
    penalties,
    votes,
    tally: [...tallyMap.values()].sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name)),
  };
}

function cycleToCharge(cycle) {
  return {
    penaltyType: cycle.penalty_type,
    penaltyValue: cycle.penalty_value,
    contributionAmount: cycle.contribution_amount,
  };
}

export function eligibleRow(row, roundNumber) {
  return row.fullyPaid && row.receivedRound < roundNumber;
}

export function loadOpenCycleId() {
  const row = getDb().prepare("SELECT id FROM cycles WHERE status = 'open'").get();
  return row?.id ?? null;
}
