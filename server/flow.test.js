import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { addContribution, addMember, closeCycle, deleteMember, drawRecipient, login, openCycle, updateRules } from "./actions.js";
import { initDatabase } from "./db.js";
import { HttpError } from "./errors.js";
import { buildState } from "./present.js";

function fresh() {
  const dir = mkdtempSync(path.join(tmpdir(), "chama-flow-"));
  initDatabase(path.join(dir, "chama.sqlite"));
}

function actor(name, pin) {
  return login(name, pin).member;
}

test("seed, partial payment, full payment, and closing advance the recipient", () => {
  fresh();
  const chair = actor("Amina Hassan", "1234");
  const opening = buildState(chair.id);
  assert.equal(opening.chama.name, "Umoja Neighbours");
  assert.equal(opening.members.length, 6);
  assert.equal(opening.openCycle.collected, 2650);
  assert.equal(opening.openCycle.expected, 6000);
  assert.equal(opening.nextRecipient.name, "Catherine Wanjiku");
  assert.equal(opening.openCycle.rows.filter((row) => row.status === "late").length, 4);
  assert.equal(opening.openCycle.rows.filter((row) => row.status === "paid").length, 2);
  assert.equal(opening.history.length, 2);
  assert.equal(opening.groupFund, 100);
  assert.ok(opening.history.some((cycle) => cycle.rows.some((row) => row.wasLate && row.name === "Esther Njeri")));

  const secretary = actor("Catherine Wanjiku", "3456");
  addMember(secretary, { name: "Grace Achieng", pin: "7890" });
  assert.throws(() => addMember(secretary, { name: "grace achieng", pin: "1111" }), (error) => {
    assert.equal(error instanceof HttpError, true);
    assert.match(error.message, /already a member/);
    return true;
  });
  const withGrace = buildState(secretary.id);
  const grace = withGrace.members.find((member) => member.name === "Grace Achieng");
  assert.equal(grace.inOpenCycle, false);
  assert.equal(withGrace.openCycle.rows.length, 6);

  const esther = withGrace.openCycle.rows.find((row) => row.name === "Esther Njeri");
  const treasurer = actor("Brian Otieno", "2345");
  assert.throws(() => addContribution(estherMember(opening), withGrace.openCycle.id, {
    memberId: esther.memberId,
    amount: 100,
    paidOn: opening.today,
    method: "cash",
  }), (error) => error instanceof HttpError && error.status === 403);

  addContribution(treasurer, withGrace.openCycle.id, {
    memberId: esther.memberId,
    amount: 300,
    paidOn: opening.today,
    method: "cash",
  });
  assert.throws(() => addContribution(treasurer, withGrace.openCycle.id, {
    memberId: esther.memberId,
    amount: -20,
    paidOn: opening.today,
    method: "cash",
  }), /negative|whole number/);

  const partial = buildState(treasurer.id);
  const estherRow = partial.openCycle.rows.find((row) => row.name === "Esther Njeri");
  assert.equal(estherRow.paid, 300);
  assert.equal(estherRow.status, "late");
  assert.throws(() => closeCycle(treasurer, partial.openCycle.id, { payoutDate: partial.today }), /Every member needs to be paid/);

  let cycleId = partial.openCycle.id;
  let owing = partial.openCycle.rows.filter((row) => !row.fullyPaid);
  for (const row of owing) {
    addContribution(treasurer, cycleId, {
      memberId: row.memberId,
      amount: row.balance,
      paidOn: partial.today,
      method: "cash",
    });
  }
  const ready = buildState(treasurer.id);
  assert.equal(ready.openCycle.everyonePaid, true);
  closeCycle(treasurer, cycleId, { payoutDate: ready.today });
  const closed = buildState(treasurer.id);
  assert.equal(closed.openCycle, null);
  assert.equal(closed.nextRecipient.name, "David Kamau");
  assert.equal(closed.history[0].recipient.name, "Catherine Wanjiku");
  assert.throws(() => closeCycle(treasurer, cycleId, { payoutDate: ready.today }), /already closed/);
  assert.throws(() => deleteMember(secretary, opening.members[0].id), /Deactivate/);

  updateRules(chair, { ...rulesOf(closed), payoutRule: "random" });
  openCycle(chair);
  const randomCycle = buildState(chair.id).openCycle;
  assert.equal(randomCycle.payoutRule, "random");
  assert.equal(randomCycle.rows.some((row) => row.name === "Grace Achieng"), true);
  assert.throws(() => drawRecipient(chair, randomCycle.id), /Nobody can be drawn/);
  const david = randomCycle.rows.find((row) => row.name === "David Kamau");
  addContribution(treasurer, randomCycle.id, {
    memberId: david.memberId,
    amount: david.balance,
    paidOn: ready.today,
    method: "cash",
  });
  drawRecipient(chair, randomCycle.id);
  const drawn = buildState(chair.id);
  assert.equal(drawn.openCycle.proposed.name, "David Kamau");
});

function estherMember(state) {
  return { ...state.me, id: state.members.find((member) => member.name === "Esther Njeri").id, roles: ["member"], active: true };
}

function rulesOf(state) {
  return {
    name: state.chama.name,
    currency: state.chama.currency,
    contributionAmount: state.chama.contributionAmount,
    frequency: state.chama.frequency,
    anchorDate: state.chama.anchorDate,
    graceDays: state.chama.graceDays,
    penaltyType: state.chama.penaltyType,
    penaltyValue: state.chama.penaltyValue,
    payoutRule: state.chama.payoutRule,
    payoutPenalties: state.chama.payoutPenalties,
  };
}
