/* A full copy of the ledger as one JSON file, and the rules for putting it back.
 *
 * The CSV export cannot do this job: it re-imports as reference data, which
 * every balance ignores, and it has nowhere to put a person, a debt or a
 * starting balance. This format carries each row whole.
 *
 * Restoring is a merge, never a replacement:
 *   entries   matched on id; the later `updated_at` wins, and a tie keeps the
 *             copy already here, so restoring twice changes nothing
 *   settings  carry no timestamp, so one this device already holds is kept and
 *             only the missing ones are filled in
 *
 * Pure functions, so verify.mjs pins the behaviour. db/local.js runs the plan
 * inside a single IndexedDB transaction.
 */

import { isFundingSnapshot } from './funding.js';

export const BACKUP_FORMAT = 'hisaab-backup';
export const BACKUP_VERSION = 1;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isAmount = (v) => Number.isSafeInteger(v) && v >= 0;
const isTime = (v) => typeof v === 'string' && Number.isFinite(new Date(v).getTime());
const isText = (v) => typeof v === 'string' && v.length > 0;
// Ids end up inside HTML attributes, and the server column is a uuid.
const isUuid = (v) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
const listOf = (ok) => (v) => Array.isArray(v) && v.every(ok);

/* Every setting worth keeping, with its name on the restore screen and what a
 * sane value looks like. */
export const BACKUP_SETTINGS = {
  'budget.funding': ['Current balances', isFundingSnapshot],
  'budget.opening': ['Opening balance', (v) => isObject(v) && Number.isSafeInteger(v.amountMinor) && isTime(v.at)],
  'budget.savingsTarget': ['Savings target', isAmount],
  'budget.lastReconciled': ['Last balance correction', (v) => isObject(v) && isTime(v.at) && Number.isSafeInteger(v.driftMinor)],
  'budget.categories': ['Category budgets', (v) => isObject(v) && Object.values(v).every(isAmount)],
  'plan.monthly': ['Monthly plan', (v) => isObject(v) && listOf((f) => isObject(f) && isText(f.name) && isAmount(f.amountMinor))(v.fixed ?? [])],
  'savings.goal': ['Savings goal', (v) => isObject(v) && isAmount(v.targetMinor)],
  schedules: ['Recurring payments', listOf((s) =>
    isObject(s) && isUuid(s.id) && isText(s.name) && isAmount(s.amountMinor) && isTime(s.nextDue) &&
    /^[a-z]+$/.test(s.cadence))],
  'schedules.dismissed': ['Dismissed suggestions', listOf(isText)],
  'capture.rules': ['Category rules', listOf((r) => isObject(r) && isUuid(r.id) && isText(r.match) && isText(r.category))],
  payees: ['Remembered payees', (v) => isObject(v) && Object.values(v).every((p) => isObject(p) && isObject(p.items))],
};

/* Left out on purpose, and listed so verify.mjs can tell a deliberate omission
 * from a new setting somebody forgot: a secret, or true of one device only. */
export const NOT_BACKED_UP = ['ingest.token', 'ingest.registered', 'ingest.enabled', 'sync.lastRun', 'backup.last'];

/** Everything a restore needs. `synced` describes this device, so it stays. */
export function buildBackup({ transactions, settings, pending = [], ownerId = null }, now = new Date()) {
  const kept = {};
  for (const key of Object.keys(BACKUP_SETTINGS)) {
    if (settings[key] !== undefined && settings[key] !== null) kept[key] = settings[key];
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exported_at: now.toISOString(),
    // The account these rows belong to, so they are never pushed into another.
    owner_id: ownerId,
    transactions: transactions.map(({ synced, ...row }) => row),
    settings: kept,
    pending,
  };
}

function rowProblem(row) {
  if (!isObject(row)) return 'not an entry';
  if (!isUuid(row.id)) return 'no valid id';
  if (typeof row.raw_name !== 'string') return 'no name';
  if (!isAmount(row.amount_minor)) return 'no valid amount';
  if (row.direction !== 'in' && row.direction !== 'out') return 'not marked in or out';
  if (!isTime(row.occurred_at) || !isTime(row.created_at) || !isTime(row.updated_at)) return 'no valid date';
  if (Object.values(row).some((v) => v !== null && typeof v === 'object')) return 'unexpected contents';
  return null;
}

/**
 * Read a backup file. Throws, in words fit for the screen, when the file as a
 * whole cannot be trusted; single damaged entries are dropped and reported, so
 * one bad row never costs the other thousand.
 */
export function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch (_) {
    throw new Error('This is not a Hisaab backup, or the download was cut short. Backups end in .json.');
  }
  if (!isObject(data) || data.format !== BACKUP_FORMAT) throw new Error('This file is not a Hisaab backup.');
  if (!Number.isInteger(data.version) || data.version < 1) throw new Error('This backup has no readable version.');
  if (data.version > BACKUP_VERSION) {
    throw new Error('This backup was made by a newer Hisaab. Update the app, then try again.');
  }
  if (!Array.isArray(data.transactions) || !isObject(data.settings)) throw new Error('This backup is incomplete.');

  const errors = [];
  const byId = new Map();
  data.transactions.forEach((row, i) => {
    const problem = rowProblem(row);
    if (problem) errors.push(`Entry ${i + 1}: ${problem}.`);
    else byId.set(row.id, row);
  });

  const settings = {};
  for (const [key, [label, ok]] of Object.entries(BACKUP_SETTINGS)) {
    if (data.settings[key] === undefined) continue;
    if (ok(data.settings[key])) settings[key] = data.settings[key];
    else errors.push(`${label}: could not be read.`);
  }

  const pending = (Array.isArray(data.pending) ? data.pending : []).filter(
    (p) => isObject(p) && isUuid(p.id) && isAmount(p.amountMinor) && isTime(p.occurred_at) && isTime(p.created_at)
  );

  return {
    exportedAt: isTime(data.exported_at) ? data.exported_at : null,
    ownerId: isUuid(data.owner_id) ? data.owner_id : null,
    transactions: [...byId.values()],
    settings,
    pending,
    errors,
  };
}

/* `synced` for a row that came out of a backup: owed to the server, but only
 * once the server's own copy has been seen. See upsertFromServer. */
export const RESTORED = 2;

const time = (iso) => new Date(iso).getTime();

/**
 * What restoring would change, given what is on the device now.
 *
 * @param backup  the result of parseBackup
 * @param current {{transactions: object[], settings: object, pending: object[]}}
 *   every row including deleted ones; a setting is `undefined` only when it was
 *   never stored, because a cleared one is a decision to respect
 */
export function planRestore(backup, current) {
  const byId = new Map(current.transactions.map((r) => [r.id, r]));
  const byKey = new Map(current.transactions.filter((r) => r.client_event_id).map((r) => [r.client_event_id, r]));

  const put = [];
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  let keptNewer = 0;
  for (const row of backup.transactions) {
    // The same imported line can sit under another id on an old device; the
    // server allows only one of them.
    const here = byId.get(row.id) || (row.client_event_id && byKey.get(row.client_event_id));
    if (here && time(here.updated_at) >= time(row.updated_at)) {
      if (time(here.updated_at) > time(row.updated_at)) keptNewer++;
      else unchanged++;
      continue;
    }
    put.push({ ...row, id: here ? here.id : row.id, synced: RESTORED });
    if (here) updated++;
    else if (!row.deleted) added++;
  }

  const settings = {};
  const filled = [];
  const keptSettings = [];
  for (const [key, value] of Object.entries(backup.settings)) {
    const label = BACKUP_SETTINGS[key][0];
    if (current.settings[key] === undefined) {
      settings[key] = value;
      filled.push(label);
    } else if (JSON.stringify(current.settings[key]) !== JSON.stringify(value)) {
      keptSettings.push(label);
    }
  }

  // A waiting payment leaves no trace once it is resolved, so on a device in
  // use there is no telling "never had it" from "already logged it". Asking
  // again about a payment that is already an entry would count it twice.
  const pending = current.transactions.length ? [] : backup.pending;

  return { put, added, updated, unchanged, keptNewer, settings, filled, keptSettings, pending };
}
