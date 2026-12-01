import assert from "node:assert/strict";
import test from "node:test";
import { addDays, nextInRotation, paymentStatus, payoutFigures, queuePlacement, wasLateAtClose } from "./logic.js";

test("payment status follows the grace period", () => {
  const graceEnds = addDays("2026-11-27", 3);
  assert.equal(graceEnds, "2026-11-30");
  const base = { due: 1000, graceEnds };
  assert.equal(paymentStatus({ ...base, paid: 1000, today: "2026-12-01" }), "paid");
  assert.equal(paymentStatus({ ...base, paid: 400, today: "2026-11-28" }), "partial");
  assert.equal(paymentStatus({ ...base, paid: 0, today: "2026-11-30" }), "unpaid");
  assert.equal(paymentStatus({ ...base, paid: 400, today: "2026-12-01" }), "late");
  assert.equal(paymentStatus({ ...base, paid: 0, today: "2026-12-01" }), "late");
});

test("penalties can stay in the fund or go out with the pot", () => {
  assert.deepEqual(payoutFigures({ collected: 6000, penalties: 100, payoutPenalties: "retain" }), { payout: 6000, retained: 100 });
  assert.deepEqual(payoutFigures({ collected: 6000, penalties: 100, payoutPenalties: "include" }), { payout: 6100, retained: 0 });
});

test("fixed rotation skips people who already received this round", () => {
  const members = [
    { id: 1, name: "Amina", rotationOrder: 1, receivedRound: 1 },
    { id: 2, name: "Brian", rotationOrder: 2, receivedRound: 1 },
    { id: 3, name: "Catherine", rotationOrder: 3, receivedRound: 0 },
    { id: 4, name: "David", rotationOrder: 4, receivedRound: 0 },
  ];
  assert.equal(nextInRotation(members, 1).member.name, "Catherine");
  assert.equal(queuePlacement(members, 1, 3).position, 1);
  assert.equal(queuePlacement(members, 1, 4).position, 2);
  assert.equal(queuePlacement(members, 1, 1).position, 3);
  const done = members.map((member) => ({ ...member, receivedRound: 1 }));
  const restart = nextInRotation(done, 1);
  assert.equal(restart.restarted, true);
  assert.equal(restart.member.name, "Amina");
  assert.equal(restart.round, 2);
});

test("a payment after the grace period counts as late", () => {
  const graceEnds = "2026-10-30";
  assert.equal(
    wasLateAtClose({
      paid: 1000,
      due: 1000,
      graceEnds,
      today: "2026-11-01",
      contributions: [{ id: 1, amount: 1000, paidOn: "2026-10-31" }],
    }),
    true,
  );
  assert.equal(
    wasLateAtClose({
      paid: 1000,
      due: 1000,
      graceEnds,
      today: "2026-11-01",
      contributions: [{ id: 1, amount: 1000, paidOn: "2026-10-30" }],
    }),
    false,
  );
});
