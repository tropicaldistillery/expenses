// The team list: who can sign in, and each person's budget.
//
// Everyone signs in as themselves. The admin adds people (pasted from a
// spreadsheet if handy) and sends each an invite: an email with a link, good
// once for INVITE_DAYS, to a page where they choose their password and are
// signed in. Only a hash of the link's token is kept. A new invite replaces
// the last one, so it is also how a forgotten password is reset.
//
// For anyone who'd rather not wait for an email, each person also starts
// with a personal code (tropical-jane-4821) the admin can read out; it stops
// working once they choose a password. Passwords are kept only as a slow
// salted hash: nobody, the admin included, can read one back.
//
// This works the same way as the Tropical Distillery merch store, so the
// team signs in to both the same way.

import { createHash, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from "node:crypto";

import { BUDGET_PERIODS, parseMoney, parseStates, stateName } from "../public/assets/shared.js";
import { ValidationError, cleanLine, isValidEmail, normalizeEmail } from "./validation.mjs";

export const MAX_PEOPLE = 1000;

/* ------------------------------------------------------------------ codes */

function codeName(name, email) {
  const plain = (text) =>
    String(text ?? "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  const first = plain(name).split(/[^a-z]+/).find((part) => part.length >= 2);
  const fromEmail = plain(String(email ?? "").split("@")[0]).split(/[^a-z]+/).find((part) => part.length >= 2);
  return (first || fromEmail || "team").slice(0, 12);
}

export function generateCode(taken = new Set(), { name = "", email = "" } = {}) {
  const who = codeName(name, email);
  for (;;) {
    const code = `tropical-${who}-${randomInt(1000, 10000)}`;
    if (!taken.has(code)) return code;
  }
}

/** Forgive capitals, spaces or underscores for hyphens, and stray punctuation. */
export function normalizeCode(value) {
  return String(value ?? "")
    .toLowerCase()
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function teamState(db) {
  return db.team ?? { people: [] };
}

function ensureTeam(db) {
  db.team ??= { people: [] };
  return db.team;
}

function codesInUse(team) {
  return new Set(team.people.map((p) => p.code).filter(Boolean));
}

/* -------------------------------------------------------------- passwords */

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function derive(password, salt) {
  return new Promise((resolve, reject) =>
    scrypt(String(password).normalize("NFKC"), salt, 32, SCRYPT, (error, key) => (error ? reject(error) : resolve(key)))
  );
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password, stored) {
  const [kind, salt, hash] = String(stored ?? "").split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const key = await derive(password, Buffer.from(salt, "base64url"));
  const expected = Buffer.from(hash, "base64url");
  return expected.length === key.length && timingSafeEqual(expected, key);
}

let dummyHash = null;
const OBVIOUS = ["password", "12345678", "123456789", "1234567890", "qwertyui", "tropical"];

/** Why a new password won't do, or null if it will. */
export function passwordProblem(password, person) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) return `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  if (password.trim() !== password) return "Take the spaces off the start and end.";
  const plain = password.toLowerCase();
  if (plain === person.email || plain === person.email.split("@")[0]) return "Choose something other than your email.";
  if (person.code && normalizeCode(password) === person.code) return "That's the code you were sent. Choose something new.";
  const obvious = /^(.)\1+$/.test(password) || OBVIOUS.some((w) => plain.startsWith(w) && plain.length <= w.length + 2);
  if (obvious) return "That's too easy to guess. Try a short phrase.";
  return null;
}

/** What a session is tied to: the code, or the password that replaced it. */
export function credentialOf(person) {
  return person.passwordHash ?? person.code;
}

export function setOwnPassword(db, personId, { hash, was }, { at }) {
  const person = ensureTeam(db).people.find((p) => p.id === personId);
  if (!person) throw new ValidationError("You're no longer on the team list. Ask the expenses admin.", {}, 403);
  if (credentialOf(person) !== was) {
    throw new ValidationError("Your sign-in was changed by the admin just now. Sign in with the new one first.", {}, 409);
  }
  person.passwordHash = hash;
  person.passwordSetAt = at;
  person.code = null;
  return person;
}

function issueCode(person, taken, at) {
  person.code = generateCode(taken, person);
  person.codeSetAt = at;
  delete person.passwordHash;
  delete person.passwordSetAt;
}

/* ---------------------------------------------------------------- invites */

export const INVITE_DAYS = 14;
export const INVITE_GONE = "This link has expired or has already been used. Ask the expenses admin to send you a new invite.";
const tokenHash = (token) => createHash("sha256").update(String(token)).digest("hex");

export function issueInvite(db, id, { by, at, days = INVITE_DAYS }) {
  const person = findPerson(ensureTeam(db), id);
  const token = randomBytes(24).toString("base64url");
  person.invite = {
    tokenHash: tokenHash(token),
    sentAt: at,
    sentBy: by,
    expiresAt: new Date(Date.parse(at) + days * 24 * 60 * 60 * 1000).toISOString(),
  };
  return { person, token };
}

export function personForInvite(team, token, now = new Date()) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const hash = tokenHash(token);
  const person = team.people.find((p) => p.invite?.tokenHash === hash);
  return person && person.invite.expiresAt > now.toISOString() ? person : null;
}

export function acceptInvite(db, token, { hash, now = new Date() }) {
  const person = personForInvite(ensureTeam(db), token, now);
  if (!person) throw new ValidationError(INVITE_GONE, {}, 410);
  person.passwordHash = hash;
  person.passwordSetAt = now.toISOString();
  person.code = null;
  delete person.invite;
  return person;
}

/* ---------------------------------------------------------------- budgets */

export function readPeriod(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return null;
  const aliases = { month: "month", monthly: "month", mo: "month", quarter: "quarter", quarterly: "quarter", qtr: "quarter", q: "quarter", year: "year", yearly: "year", annual: "year", annually: "year", yr: "year" };
  return aliases[text] ?? null;
}

/**
 * A budget from the admin: { amount: "500" | "$1,200.00", period } →
 * { amountCents, period }, or null to take a budget away.
 */
export function readBudget(input, errors = {}, field = "budget") {
  const src = input && typeof input === "object" ? input : {};
  const raw = String(src.amount ?? "").trim();
  if (!raw) return null;
  const amountCents = parseMoney(raw);
  const period = readPeriod(src.period) ?? (src.period ? null : "year");
  if (amountCents === null) errors[field] = "Enter the budget in dollars, like 500 or 1,200.50.";
  else if (amountCents === 0) return null;
  if (!period) errors[`${field}Period`] = `Choose ${BUDGET_PERIODS.map((p) => p.label.toLowerCase()).join(", ")}.`;
  return amountCents === null || !period ? null : { amountCents, period };
}

/**
 * Budgets pasted from a spreadsheet, one person per line, columns in any
 * order, comma- or tab-separated:
 *   jane@tropicaldistillery.com, 500
 *   Jane Rep, jane@tropicaldistillery.com, $1,200, quarterly
 * A header row is skipped. Amounts may carry $ and thousands commas only
 * when the line is tab-separated or the amount is quoted ("1,200").
 */
export function parseBudgetLines(text, { defaultPeriod = "year" } = {}) {
  const rows = [];
  const invalid = [];
  const lines = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > MAX_PEOPLE) throw new ValidationError(`Load at most ${MAX_PEOPLE} budgets at a time.`, {});
  for (const line of lines) {
    const cells = splitCells(line);
    const emailCell = cells.findIndex((c) => c.includes("@"));
    if (emailCell < 0) {
      if (!/e-?mail/i.test(line)) invalid.push({ line: cleanLine(line, 120), problem: "No email address" });
      continue; // a header row
    }
    const email = normalizeEmail(cells[emailCell]);
    if (!isValidEmail(email)) {
      invalid.push({ line: cleanLine(line, 120), problem: "Email isn't valid" });
      continue;
    }
    const rest = cells.filter((_, i) => i !== emailCell);
    const amountIndex = rest.findIndex((c) => parseMoney(c) !== null);
    if (amountIndex < 0) {
      invalid.push({ line: cleanLine(line, 120), problem: "No amount" });
      continue;
    }
    const amountCents = parseMoney(rest[amountIndex]);
    const others = rest.filter((_, i) => i !== amountIndex);
    const periodIndex = others.findIndex((c) => readPeriod(c));
    const period = periodIndex >= 0 ? readPeriod(others[periodIndex]) : defaultPeriod;
    const name = cleanLine(others.filter((_, i) => i !== periodIndex).join(" "), 80);
    rows.push({ email, name, amountCents, period });
  }
  return { rows, invalid };
}

function splitCells(line) {
  if (line.includes("\t")) return line.split("\t").map((c) => c.trim().replace(/^"|"$/g, ""));
  const cells = [];
  let cell = "";
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (ch === "," && !quoted) {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  cells.push(cell.trim());
  return cells.filter(Boolean);
}

/**
 * Apply loaded budgets. People already on the list get the new budget; with
 * `addMissing`, anyone not yet on it is added (and can be invited).
 */
export function applyBudgets(db, text, { by, at, defaultPeriod = "month", addMissing = false }) {
  const team = ensureTeam(db);
  const { rows, invalid } = parseBudgetLines(text, { defaultPeriod });
  if (!rows.length && !invalid.length) throw new ValidationError("Paste at least one line with an email and an amount.", { budgets: "Nothing to load." });
  const updated = [];
  const added = [];
  const unknown = [];
  const taken = codesInUse(team);
  for (const row of rows) {
    let person = team.people.find((p) => p.email === row.email);
    if (!person) {
      if (!addMissing) {
        unknown.push(row.email);
        continue;
      }
      if (team.people.length >= MAX_PEOPLE) throw new ValidationError(`The team list holds at most ${MAX_PEOPLE} people.`, {});
      person = newPerson({ name: row.name || db.members?.[row.email]?.name || "", email: row.email }, taken, { by, at });
      taken.add(person.code);
      team.people.push(person);
      added.push(person);
    } else {
      updated.push(person);
    }
    if (row.name && !person.name) person.name = row.name;
    person.budget = row.amountCents > 0 ? { amountCents: row.amountCents, period: row.period } : null;
    person.budgetSetAt = at;
  }
  return { updated, added, unknown, invalid };
}

/* ---------------------------------------------------------------- the list */

export function parseTeamEntries(text) {
  const entries = [];
  const invalid = [];
  const seen = new Set();
  const lines = String(text ?? "").split(/\r?\n|;/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > MAX_PEOPLE) {
    throw new ValidationError(`Add at most ${MAX_PEOPLE} people at a time.`, { entries: "That's too many lines." });
  }
  for (const line of lines) {
    let name = "";
    let email = "";
    const angle = /^(.*)<([^>]+)>\s*$/.exec(line);
    if (angle) {
      name = angle[1];
      email = angle[2];
    } else {
      const parts = line.split(/[,\t]/).map((p) => p.trim()).filter(Boolean);
      const at = parts.findIndex((p) => p.includes("@"));
      if (at >= 0) {
        email = parts[at];
        name = parts.filter((_, i) => i !== at && parseMoney(parts[i]) === null && !readPeriod(parts[i])).join(" ");
      }
    }
    email = normalizeEmail(email);
    name = cleanLine(name.replace(/^["']|["']$/g, ""), 80);
    if (!isValidEmail(email)) {
      invalid.push(cleanLine(line, 120));
      continue;
    }
    if (seen.has(email)) continue;
    seen.add(email);
    entries.push({ name, email });
  }
  return { entries, invalid };
}

function newPerson({ name, email }, taken, { by, at }) {
  return {
    id: randomUUID(),
    name,
    email,
    code: generateCode(taken, { name, email }),
    codeSetAt: at,
    addedAt: at,
    addedBy: by,
    budget: null,
  };
}

/** Add people to the list, each with a fresh code. Existing emails are skipped. */
export function addPeople(db, text, { by, at, budget = null }) {
  const team = ensureTeam(db);
  const { entries, invalid } = parseTeamEntries(text);
  if (!entries.length && !invalid.length) {
    throw new ValidationError("Add at least one email address.", { entries: "Add at least one email address." });
  }
  if (team.people.length + entries.length > MAX_PEOPLE) {
    throw new ValidationError(`The team list holds at most ${MAX_PEOPLE} people.`, {});
  }
  const taken = codesInUse(team);
  const added = [];
  const already = [];
  for (const { name, email } of entries) {
    if (team.people.some((p) => p.email === email)) {
      already.push(email);
      continue;
    }
    const person = newPerson({ name: name || db.members?.[email]?.name || "", email }, taken, { by, at });
    if (budget) {
      person.budget = { ...budget };
      person.budgetSetAt = at;
    }
    taken.add(person.code);
    team.people.push(person);
    added.push(person);
  }
  return { added, already, invalid };
}

export function findPerson(team, id) {
  const person = team.people.find((p) => p.id === id);
  if (!person) throw new ValidationError("That person isn't on the team list.", {}, 404);
  return person;
}

/** Rename, change email or budget, or issue a new code (which signs them out). */
export function updatePerson(db, id, patch, { at }) {
  const team = ensureTeam(db);
  const person = findPerson(team, id);
  const src = patch && typeof patch === "object" ? patch : {};
  const errors = {};

  if ("email" in src) {
    const email = normalizeEmail(src.email);
    if (!isValidEmail(email)) errors.email = "Enter a valid email address.";
    else if (team.people.some((p) => p.id !== id && p.email === email)) errors.email = "Someone else on the list has that email.";
    else person.email = email;
  }
  if ("name" in src) person.name = cleanLine(src.name, 80);
  if ("budget" in src) {
    const budget = src.budget === null ? null : readBudget(src.budget, errors);
    if (!errors.budget && !errors.budgetPeriod) {
      person.budget = budget;
      person.budgetSetAt = at;
    }
  }
  if (Object.keys(errors).length) throw new ValidationError("Some details need attention.", errors);
  if (src.resetCode === true) issueCode(person, codesInUse(team), at);
  return person;
}

/** Their claims stay, with their name on them; they can no longer sign in. */
export function removePerson(db, id) {
  const team = ensureTeam(db);
  const person = findPerson(team, id);
  team.people.splice(team.people.indexOf(person), 1);
  return person;
}

/* ------------------------------------------------------------ the table */

/**
 * Save the team table from the admin console in one go: each row is
 * { id?, name, email, budget: { amount, period } }. Rows with an id change
 * that person; rows without one add someone; blank new rows are ignored.
 * Every row is checked first, so either all of it is saved or none of it,
 * with errors keyed "rows.<index>.<field>".
 */
export function saveTeamTable(db, rows, { by, at }) {
  const team = ensureTeam(db);
  if (!Array.isArray(rows)) throw new ValidationError("There's nothing to save.", {});
  if (rows.length > MAX_PEOPLE) throw new ValidationError(`The team list holds at most ${MAX_PEOPLE} people.`, {});

  const errors = {};
  const plan = [];
  const seen = new Map();
  const listed = new Set(rows.map((row) => (row && typeof row === "object" && row.id ? String(row.id) : "")).filter(Boolean));

  rows.forEach((row, i) => {
    const src = row && typeof row === "object" ? row : {};
    const id = src.id ? String(src.id) : null;
    const name = cleanLine(src.name ?? "", 80);
    const rawEmail = String(src.email ?? "").trim();
    const budgetIn = src.budget && typeof src.budget === "object" ? src.budget : {};
    const amount = String(budgetIn.amount ?? "").trim();
    const isAdmin = src.isAdmin === true;
    const statesText = String(src.states ?? "").trim();
    if (!id && !name && !rawEmail && !amount && !isAdmin && !statesText) return;

    const person = id ? team.people.find((p) => p.id === id) : null;
    const field = `rows.${i}`;
    if (id && !person) {
      errors[`${field}.email`] = "This person was removed elsewhere. Reload the page.";
      return;
    }

    const email = normalizeEmail(rawEmail);
    if (!rawEmail) errors[`${field}.email`] = "Add their email address.";
    else if (!isValidEmail(email)) errors[`${field}.email`] = "Enter a valid email address.";
    else if (seen.has(email)) errors[`${field}.email`] = `Row ${seen.get(email) + 1} has this email too.`;
    else {
      // Someone not in this table (added in another tab, say) with the same email.
      const other = team.people.find((p) => p.email === email && p.id !== id && !listed.has(p.id));
      if (other) errors[`${field}.email`] = `${other.name || email} already has this email.`;
      seen.set(email, i);
    }

    const budget = readBudget({ amount, period: budgetIn.period }, errors, `${field}.budget`);
    const { codes: states, unknown } = parseStates(statesText);
    if (unknown.length) errors[`${field}.states`] = `"${unknown[0]}" isn't a state. Use codes like FL, GA.`;
    plan.push({ person, name, email, budget, isAdmin, states });
  });

  if (Object.keys(errors).length) throw new ValidationError("Some rows need attention.", errors);
  const adding = plan.filter((p) => !p.person).length;
  if (team.people.length + adding > MAX_PEOPLE) throw new ValidationError(`The team list holds at most ${MAX_PEOPLE} people.`, {});

  const sameBudget = (a, b) => (!a && !b) || (a && b && a.amountCents === b.amountCents && a.period === b.period);
  const taken = codesInUse(team);
  const added = [];
  const updated = [];
  const sameStates = (a = [], b = []) => a.length === b.length && a.every((code) => b.includes(code));
  for (const { person, name, email, budget, isAdmin, states } of plan) {
    if (person) {
      let changed = false;
      if (person.name !== name) {
        person.name = name;
        changed = true;
      }
      if (person.email !== email) {
        person.email = email;
        changed = true;
      }
      if (!sameBudget(person.budget, budget)) {
        person.budget = budget ? { ...budget } : null;
        person.budgetSetAt = at;
        changed = true;
      }
      if ((person.isAdmin === true) !== isAdmin) {
        person.isAdmin = isAdmin;
        changed = true;
      }
      if (!sameStates(person.states ?? [], states)) {
        person.states = states;
        changed = true;
      }
      if (changed) updated.push(person);
      continue;
    }
    const fresh = newPerson({ name: name || db.members?.[email]?.name || "", email }, taken, { by, at });
    if (budget) {
      fresh.budget = { ...budget };
      fresh.budgetSetAt = at;
    }
    if (isAdmin) fresh.isAdmin = true;
    if (states.length) fresh.states = states;
    taken.add(fresh.code);
    team.people.push(fresh);
    added.push(fresh);
  }
  return { added, updated };
}

/* ---------------------------------------------------------------- sign-in */

/**
 * The person with this email whose code or own password this is, or null.
 * Codes forgive capitals and spacing; a password must match exactly.
 */
export async function personForSignIn(team, email, secret, safeEqual) {
  const person = team.people.find((p) => p.email === email);
  const supplied = String(secret ?? "");
  if (person?.passwordHash) return (await verifyPassword(supplied, person.passwordHash)) ? person : null;
  // The same work for an unknown email or a code, so a miss takes the same time.
  dummyHash ??= hashPassword("not-a-real-password");
  await verifyPassword(supplied, await dummyHash);
  const ok = safeEqual(normalizeCode(supplied), person?.code || "not-a-real-code-00");
  return ok && person ? person : null;
}

/** What the admin console shows for each person (never a password hash). */
export function adminPerson(person, member = {}) {
  return {
    id: person.id,
    name: person.name,
    email: person.email,
    addedAt: person.addedAt,
    hasPassword: Boolean(person.passwordHash),
    passwordSetAt: person.passwordSetAt ?? null,
    hasCode: Boolean(person.code),
    invitedAt: person.invite?.sentAt ?? null,
    inviteExpiresAt: person.invite?.expiresAt ?? null,
    lastSignInAt: member.lastSignInAt ?? null,
    budget: person.budget ?? null,
    isAdmin: person.isAdmin === true,
    states: person.states ?? [],
  };
}

/* ---------------------------------------------------------- brand budgets */

/**
 * Load one month's case sales by state, which make the next month's brand
 * budgets: { month: "2026-11", rate: "2.00", rows: [{ state, cases }] }.
 * The month's list is replaced as a whole; a state left out has no budget
 * the month after. Errors are keyed "brand.<index>.<field>".
 */
export function saveBrandSales(db, body, { by, at, today }) {
  const src = body && typeof body === "object" ? body : {};
  const errors = {};
  const month = String(src.month ?? "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) errors.month = "Choose the month the cases were sold.";
  else if (month > today.slice(0, 7)) errors.month = "That month hasn't happened yet.";
  const rateCents = parseMoney(src.rate ?? "2");
  if (!rateCents) errors.rate = "Enter the amount a case, like 2.00.";
  const rows = Array.isArray(src.rows) ? src.rows : [];
  if (rows.length > 60) throw new ValidationError("That's more states than there are.", {});
  const cases = {};
  rows.forEach((row, i) => {
    const r = row && typeof row === "object" ? row : {};
    const stateText = String(r.state ?? "").trim();
    const casesText = String(r.cases ?? "").trim().replace(/[,\s]/g, "");
    if (!stateText && !casesText) return;
    const field = `brand.${i}`;
    const { codes, unknown } = parseStates(stateText);
    if (!stateText) errors[`${field}.state`] = "Choose the state.";
    else if (unknown.length || codes.length !== 1) errors[`${field}.state`] = "Choose one state.";
    else if (cases[codes[0]] !== undefined) errors[`${field}.state`] = `${stateName(codes[0])} is in the list twice.`;
    const n = Number(casesText);
    if (!/^\d{1,7}$/.test(casesText)) errors[`${field}.cases`] = "Enter the cases sold, like 1200.";
    if (codes.length === 1 && cases[codes[0]] === undefined) cases[codes[0]] = n;
  });
  if (Object.keys(errors).length) throw new ValidationError("Some details need attention.", errors);
  db.brandSales ??= {};
  if (!Object.keys(cases).length) delete db.brandSales[month];
  else db.brandSales[month] = { rateCents, cases, setAt: at, setBy: by };
  return db.brandSales[month] ?? null;
}
