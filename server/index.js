import express from "express";
import { DEMO_ACCOUNTS } from "./demo.js";
import { getChama, initDatabase, listMembers, memberFromToken } from "./db.js";
import { buildState } from "./present.js";
import {
  addContribution,
  addMember,
  addNote,
  addPenalty,
  applyLatePenalties,
  castVote,
  clearOverride,
  closeCycle,
  confirmVote,
  deleteContribution,
  deleteMember,
  deletePenalty,
  drawRecipient,
  login,
  logout,
  openCycle,
  overrideRecipient,
  reorderMembers,
  setActive,
  setRoles,
  updateRules,
} from "./actions.js";

initDatabase();

const app = express();
app.use(express.json({ limit: "200kb" }));

function fail(res, error) {
  const status = error.status || 500;
  if (status >= 500) console.error(error);
  res.status(status).json({
    error: status >= 500 ? "Something went wrong on this computer." : error.message,
  });
}

function wrap(fn) {
  return (req, res) => {
    try {
      fn(req, res);
    } catch (error) {
      fail(res, error);
    }
  };
}

function auth(req, res, next) {
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const member = memberFromToken(token);
  if (!member) {
    res.status(401).json({ error: "Please sign in again." });
    return;
  }
  req.member = member;
  req.token = token;
  next();
}

function sendState(req, res) {
  res.json({ state: buildState(req.member.id) });
}

app.get("/api/meta", wrap((req, res) => {
  const chama = getChama();
  res.json({
    chamaName: chama.name,
    members: listMembers().map((member) => ({ name: member.name, roles: member.roles, active: member.active })),
    demoPins: DEMO_ACCOUNTS.map((account) => ({ name: account.name, pin: account.pin, roles: account.roles })),
  });
}));

app.post("/api/login", wrap((req, res) => {
  const result = login(req.body?.name, req.body?.pin);
  res.json({ token: result.token, state: buildState(result.member.id) });
}));

app.post("/api/logout", auth, wrap((req, res) => {
  logout(req.token);
  res.json({ ok: true });
}));

app.get("/api/state", auth, wrap(sendState));

app.put("/api/rules", auth, wrap((req, res) => {
  updateRules(req.member, req.body || {});
  sendState(req, res);
}));

app.post("/api/members", auth, wrap((req, res) => {
  addMember(req.member, req.body || {});
  sendState(req, res);
}));

app.put("/api/members/:id/roles", auth, wrap((req, res) => {
  setRoles(req.member, Number(req.params.id), req.body?.roles);
  sendState(req, res);
}));

app.post("/api/members/:id/active", auth, wrap((req, res) => {
  setActive(req.member, Number(req.params.id), Boolean(req.body?.active));
  sendState(req, res);
}));

app.delete("/api/members/:id", auth, wrap((req, res) => {
  deleteMember(req.member, Number(req.params.id));
  sendState(req, res);
}));

app.put("/api/rotation", auth, wrap((req, res) => {
  reorderMembers(req.member, req.body?.ids);
  sendState(req, res);
}));

app.post("/api/notes", auth, wrap((req, res) => {
  addNote(req.member, req.body || {});
  sendState(req, res);
}));

app.post("/api/cycles", auth, wrap((req, res) => {
  openCycle(req.member);
  sendState(req, res);
}));

app.post("/api/cycles/:id/contributions", auth, wrap((req, res) => {
  addContribution(req.member, Number(req.params.id), req.body || {});
  sendState(req, res);
}));

app.delete("/api/cycles/:id/contributions/:contributionId", auth, wrap((req, res) => {
  deleteContribution(req.member, Number(req.params.id), Number(req.params.contributionId));
  sendState(req, res);
}));

app.post("/api/cycles/:id/penalties", auth, wrap((req, res) => {
  addPenalty(req.member, Number(req.params.id), req.body || {});
  sendState(req, res);
}));

app.delete("/api/cycles/:id/penalties/:penaltyId", auth, wrap((req, res) => {
  deletePenalty(req.member, Number(req.params.id), Number(req.params.penaltyId));
  sendState(req, res);
}));

app.post("/api/cycles/:id/late-penalties", auth, wrap((req, res) => {
  applyLatePenalties(req.member, Number(req.params.id));
  sendState(req, res);
}));

app.post("/api/cycles/:id/draw", auth, wrap((req, res) => {
  drawRecipient(req.member, Number(req.params.id));
  sendState(req, res);
}));

app.post("/api/cycles/:id/votes", auth, wrap((req, res) => {
  castVote(req.member, Number(req.params.id), req.body?.candidateId);
  sendState(req, res);
}));

app.post("/api/cycles/:id/confirm-vote", auth, wrap((req, res) => {
  confirmVote(req.member, Number(req.params.id), req.body?.memberId);
  sendState(req, res);
}));

app.post("/api/cycles/:id/override", auth, wrap((req, res) => {
  overrideRecipient(req.member, Number(req.params.id), req.body?.memberId, req.body?.reason);
  sendState(req, res);
}));

app.delete("/api/cycles/:id/override", auth, wrap((req, res) => {
  clearOverride(req.member, Number(req.params.id));
  sendState(req, res);
}));

app.post("/api/cycles/:id/close", auth, wrap((req, res) => {
  closeCycle(req.member, Number(req.params.id), req.body || {});
  sendState(req, res);
}));

app.use("/api", (req, res) => {
  res.status(404).json({ error: "Not found." });
});

const port = Number(process.env.PORT || 3001);
app.listen(port, "127.0.0.1", () => {
  console.log(`Chama Flow API listening on http://127.0.0.1:${port}`);
});
