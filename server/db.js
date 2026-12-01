import fs from "node:fs";
import path from "node:path";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { DEMO_ACCOUNTS } from "./demo.js";
import { addDays, addMonths, todayISO } from "./logic.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const defaultDbPath = path.join(root, "data", "chama.sqlite");

let db;

export function hashPin(pin) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(String(pin), salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

export function checkPin(pin, stored) {
  const [salt, hash] = String(stored).split(":");
  if (!salt || !hash) return false;
  const actual = Buffer.from(hash, "hex");
  const test = scryptSync(String(pin), salt, 32);
  if (actual.length !== test.length) return false;
  return timingSafeEqual(actual, test);
}

export function initDatabase(dbPath = process.env.CHAMA_DB || defaultDbPath) {
  if (db) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  migrate();
  const existing = db.prepare("SELECT COUNT(*) AS count FROM chama").get();
  if (existing.count === 0) seed();
  return db;
}

export function getDb() {
  if (!db) initDatabase();
  return db;
}

export function transaction(fn) {
  const database = getDb();
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      /* rollback already closed */
    }
    throw error;
  }
}

function migrate() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chama (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      currency TEXT NOT NULL,
      contribution_amount INTEGER NOT NULL,
      frequency TEXT NOT NULL,
      anchor_date TEXT NOT NULL,
      grace_days INTEGER NOT NULL,
      penalty_type TEXT NOT NULL,
      penalty_value REAL NOT NULL,
      payout_rule TEXT NOT NULL,
      payout_penalties TEXT NOT NULL,
      round_number INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      pin_hash TEXT NOT NULL,
      roles TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      rotation_order INTEGER NOT NULL,
      received_round INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cycles (
      id INTEGER PRIMARY KEY,
      number INTEGER NOT NULL UNIQUE,
      status TEXT NOT NULL,
      start_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      payout_rule TEXT NOT NULL,
      contribution_amount INTEGER NOT NULL,
      grace_days INTEGER NOT NULL,
      penalty_type TEXT NOT NULL,
      penalty_value REAL NOT NULL,
      payout_penalties TEXT NOT NULL,
      round_number INTEGER NOT NULL,
      proposed_member_id INTEGER,
      proposal_note TEXT NOT NULL DEFAULT '',
      override_member_id INTEGER,
      override_reason TEXT,
      recipient_member_id INTEGER,
      payout_amount INTEGER,
      payout_date TEXT,
      penalties_retained INTEGER,
      close_reason TEXT,
      opened_at TEXT NOT NULL,
      closed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS cycle_members (
      cycle_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      rotation_order INTEGER NOT NULL,
      was_late INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (cycle_id, member_id)
    );

    CREATE TABLE IF NOT EXISTS contributions (
      id INTEGER PRIMARY KEY,
      cycle_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      paid_on TEXT NOT NULL,
      method TEXT NOT NULL,
      reference TEXT,
      recorded_by INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS penalties (
      id INTEGER PRIMARY KEY,
      cycle_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      note TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0,
      applied_by INTEGER NOT NULL,
      applied_on TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS votes (
      id INTEGER PRIMARY KEY,
      cycle_id INTEGER NOT NULL,
      voter_id INTEGER NOT NULL,
      candidate_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (cycle_id, voter_id)
    );

    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY,
      body TEXT NOT NULL,
      meeting_date TEXT NOT NULL,
      author_id INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      member_id INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

function seed() {
  const today = todayISO();
  const cycle3 = addDays(today, -4);
  const cycle2 = addMonths(cycle3, -1);
  const cycle1 = addMonths(cycle3, -2);
  const grace = 3;
  const amount = 1000;

  transaction(() => {
    db.prepare(
      `INSERT INTO chama (
        name, currency, contribution_amount, frequency, anchor_date, grace_days,
        penalty_type, penalty_value, payout_rule, payout_penalties, round_number
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "Umoja Neighbours",
      "KES",
      amount,
      "monthly",
      cycle1,
      grace,
      "flat",
      100,
      "fixed",
      "retain",
      1,
    );

    const insertMember = db.prepare(
      `INSERT INTO members (name, pin_hash, roles, active, rotation_order, received_round, joined_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
    );
    DEMO_ACCOUNTS.forEach((account, index) => {
      insertMember.run(
        account.name,
        hashPin(account.pin),
        JSON.stringify(account.roles),
        index + 1,
        account.receivedRound,
        cycle1,
      );
    });

    const members = db.prepare("SELECT id, name FROM members ORDER BY rotation_order").all();
    const idByName = Object.fromEntries(members.map((member) => [member.name, member.id]));
    const brian = idByName["Brian Otieno"];
    const esther = idByName["Esther Njeri"];

    insertClosedCycle({
      number: 1,
      start: cycle1,
      recipientId: idByName["Amina Hassan"],
      amount,
      grace,
      lateName: null,
      brian,
      members,
    });
    insertClosedCycle({
      number: 2,
      start: cycle2,
      recipientId: idByName["Brian Otieno"],
      amount,
      grace,
      lateName: "Esther Njeri",
      lateId: esther,
      brian,
      members,
    });

    const open = db.prepare(
      `INSERT INTO cycles (
        number, status, start_date, due_date, payout_rule, contribution_amount, grace_days,
        penalty_type, penalty_value, payout_penalties, round_number, proposed_member_id,
        proposal_note, opened_at
      ) VALUES (3, 'open', ?, ?, 'fixed', ?, ?, 'flat', 100, 'retain', 1, ?, ?, ?)`,
    ).run(
      cycle3,
      cycle3,
      amount,
      grace,
      idByName["Catherine Wanjiku"],
      "Catherine Wanjiku is next in the rotation.",
      `${cycle3}T09:00:00`,
    );
    const cycleId = Number(open.lastInsertRowid);
    const link = db.prepare(
      "INSERT INTO cycle_members (cycle_id, member_id, rotation_order, was_late) VALUES (?, ?, ?, 0)",
    );
    for (const member of members) link.run(cycleId, member.id, member.rotation_order);

    const pay = db.prepare(
      `INSERT INTO contributions (cycle_id, member_id, amount, paid_on, method, reference, recorded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const payments = [
      ["Amina Hassan", 1000, cycle3, "cash", null],
      ["Brian Otieno", 400, addDays(cycle3, 1), "cash", null],
      ["David Kamau", 1000, cycle3, "mpesa", "QWE1234567"],
      ["Felix Mwangi", 250, addDays(cycle3, 2), "cash", null],
    ];
    for (const [name, paid, date, method, reference] of payments) {
      pay.run(cycleId, idByName[name], paid, date, method, reference, brian, `${date}T10:00:00`);
    }

    db.prepare(
      `INSERT INTO notes (body, meeting_date, author_id, created_at) VALUES (?, ?, ?, ?)`,
    ).run(
      "Agreed to keep late penalties in the group fund. The rotation stays in the current order.",
      cycle2,
      idByName["Catherine Wanjiku"],
      `${cycle2}T18:00:00`,
    );
  });
}

function insertClosedCycle({ number, start, recipientId, amount, grace, lateName, lateId, brian, members }) {
  const graceEnds = addDays(start, grace);
  const latePaidOn = addDays(graceEnds, 1);
  const info = db.prepare(
    `INSERT INTO cycles (
      number, status, start_date, due_date, payout_rule, contribution_amount, grace_days,
      penalty_type, penalty_value, payout_penalties, round_number, proposed_member_id,
      proposal_note, recipient_member_id, payout_amount, payout_date, penalties_retained,
      opened_at, closed_at
    ) VALUES (?, 'closed', ?, ?, 'fixed', ?, ?, 'flat', 100, 'retain', 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    number,
    start,
    start,
    amount,
    grace,
    recipientId,
    "Fixed rotation.",
    recipientId,
    members.length * amount,
    start,
    lateId ? 100 : 0,
    `${start}T09:00:00`,
    `${start}T17:00:00`,
  );
  const cycleId = Number(info.lastInsertRowid);
  const link = db.prepare(
    "INSERT INTO cycle_members (cycle_id, member_id, rotation_order, was_late) VALUES (?, ?, ?, ?)",
  );
  const pay = db.prepare(
    `INSERT INTO contributions (cycle_id, member_id, amount, paid_on, method, reference, recorded_by, created_at)
     VALUES (?, ?, ?, ?, 'cash', NULL, ?, ?)`,
  );
  for (const member of members) {
    const late = member.name === lateName;
    link.run(cycleId, member.id, member.rotation_order, late ? 1 : 0);
    const paidOn = late ? latePaidOn : start;
    pay.run(cycleId, member.id, amount, paidOn, brian, `${paidOn}T11:00:00`);
  }
  if (lateId) {
    db.prepare(
      `INSERT INTO penalties (cycle_id, member_id, amount, note, auto, applied_by, applied_on)
       VALUES (?, ?, 100, ?, 1, ?, ?)`,
    ).run(cycleId, lateId, "Paid after the grace period.", brian, latePaidOn);
  }
}

export function rowMember(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    roles: JSON.parse(row.roles),
    active: Boolean(row.active),
    rotationOrder: row.rotation_order,
    receivedRound: row.received_round,
    joinedAt: row.joined_at,
    pinHash: row.pin_hash,
  };
}

export function getChama() {
  const row = getDb().prepare("SELECT * FROM chama WHERE id = 1").get();
  return mapChama(row);
}

function mapChama(row) {
  return {
    id: row.id,
    name: row.name,
    currency: row.currency,
    contributionAmount: row.contribution_amount,
    frequency: row.frequency,
    anchorDate: row.anchor_date,
    graceDays: row.grace_days,
    penaltyType: row.penalty_type,
    penaltyValue: row.penalty_value,
    payoutRule: row.payout_rule,
    payoutPenalties: row.payout_penalties,
    roundNumber: row.round_number,
  };
}

export function listMembers() {
  return getDb().prepare("SELECT * FROM members ORDER BY active DESC, rotation_order, id").all().map(rowMember);
}

export function getMember(id) {
  return rowMember(getDb().prepare("SELECT * FROM members WHERE id = ?").get(id));
}

export function getMemberByName(name) {
  return rowMember(getDb().prepare("SELECT * FROM members WHERE name = ? COLLATE NOCASE").get(String(name).trim()));
}

export function createSession(memberId) {
  const token = randomBytes(24).toString("hex");
  getDb().prepare("INSERT INTO sessions (token, member_id, created_at) VALUES (?, ?, ?)").run(
    token,
    memberId,
    new Date().toISOString(),
  );
  return token;
}

export function memberFromToken(token) {
  if (!token) return null;
  const row = getDb()
    .prepare(
      `SELECT members.* FROM sessions JOIN members ON members.id = sessions.member_id WHERE sessions.token = ?`,
    )
    .get(token);
  return rowMember(row);
}

export function deleteSession(token) {
  getDb().prepare("DELETE FROM sessions WHERE token = ?").run(token);
}
