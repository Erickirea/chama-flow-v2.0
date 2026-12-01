export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function assertRole(member, role) {
  if (!member.active) {
    throw new HttpError(403, "Your membership is not active, so you cannot change records.");
  }
  if (!member.roles.includes(role)) {
    const who = {
      chair: "Only the chair can do that.",
      treasurer: "Only the treasurer can do that.",
      secretary: "Only the secretary can do that.",
    };
    throw new HttpError(403, who[role] || "You cannot do that.");
  }
}
