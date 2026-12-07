// ===========================================================================
// LINK COMPANIES' DASHBOARDS IN ONE GO — the work behind deploy/link-dashboards.sh.
//
//   sudo bash /opt/sgk-analytics-api/deploy/link-dashboards.sh SGK1.<code>
//
// The code is the line the CloudShell step prints. For each company in it, it
// carries:
//   • the company's client name(s) in the delivery system, read off that
//     company's OWN Power BI report — so its dashboard counts exactly the orders
//     its report counts;
//   • every portal account with that company's name: its id, its name, whether
//     anybody logs into it, and whether it is archived.
// Nothing is typed by hand and nothing is guessed.
//
// For each company:
//   1. WHICH ACCOUNT. The id is the lockdown key: a login sees a company's
//      figures only if it carries that id. One live account → that one. Two →
//      the one people log into, or the one already on a dashboard. A dashboard
//      sitting on an account nobody can use (nobody logs in, or archived) moves
//      to the one people do log into. Anything less clear is skipped, and the
//      reason is printed.
//   2. WHICH ORDERS. Each client name must exist in the delivery system and
//      must not belong to another company — two owners would mean two companies
//      see the same orders, so that company is skipped instead.
// Then, once for the whole run, the same safety steps as add-client.sh: shows
// exactly what it will save and waits for a yes; keeps a dated copy of the
// settings file and changes the CLIENT_MAP line only; proves the lockdown with
// the code that will actually run (any failure puts the old file back, with no
// restart); restarts once and checks the service answers.
// Every company that is not in the code is left exactly as it is.
// ===========================================================================
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(import.meta.url);
const APP = path.resolve(path.dirname(HERE), '..');
const ENVF = process.env.SGK_ENV_FILE || '/etc/sgk-analytics.env';
const SERVICE = 'sgk-analytics-api';
const PREFIX = 'SGK1.';

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const slugOf = (name) => norm(name).slice(0, 24);
const say = (s = '') => stdout.write(`${s}\n`);
const stop = (msg) => { say(`\n✖ ${msg}`); process.exit(1); };
const count = (n) => Number(n || 0).toLocaleString('en-GB');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// A portal company id: the name squashed to 24 letters at most, a dash, then the
// time it was made (base 36) and a few random letters.
const isPortalId = (id) => /^[a-z0-9]{1,24}-[a-z0-9]{10,}$/.test(String(id || ''));
const keysOf = (c) => (Array.isArray(c?.sqlKey) ? c.sqlKey : [c?.sqlKey])
  .filter((k) => k != null && k !== '').map(String);

// The day the portal made an id — it is written into the id itself.
function madeOn(id) {
  const t = parseInt(String(id).split('-')[1]?.slice(0, 8) || '', 36);
  if (!Number.isFinite(t) || t < Date.UTC(2020, 0, 1) || t > Date.now() + 864e5) return '';
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
const accountText = (id) => `${id}${madeOn(id) ? `, made ${madeOn(id)}` : ''}`;

// One company, however it is written: "Kove Ltd" = "Kove" = "Kove Limited",
// "Highgrove Beds" = "Highgrovebeds", "Trampoline" = "TrampolinesUK",
// "Grass & Carpet" = "Grass and Carpet". The CloudShell step uses the same rule.
const TAIL = ['limited', 'ltd', 'plc', 'llp', 'inc', 'uk'];
export function core(s) {
  let w = String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((x) => x && x !== 'and');
  if (w.length > 1 && w[0] === 'the') w = w.slice(1);
  let j = w.join('');
  for (let cut = true; cut;) {
    cut = false;
    for (const t of TAIL) if (j.endsWith(t) && j.length - t.length >= 3) { j = j.slice(0, -t.length); cut = true; }
  }
  return j;
}
export function alike(a, b) {
  const x = core(a);
  const y = core(b);
  return Boolean(x) && Boolean(y) && (x === y || `${x}s` === y || `${y}s` === x || `${x}es` === y || `${y}es` === x);
}

// ── the settings file, read the way systemd reads it ─────────────────────────
// KEY=value per line; '#' or ';' at the start is a comment; a value starting
// with ' or " is quoted; an unquoted value runs to the end of the line, with a
// backslash taking the next character literally. A later line wins.
function parseEnv(text) {
  const lines = text.split('\n');
  const vars = new Map();
  lines.forEach((line, i) => {
    const t = line.replace(/\r$/, '');
    if (!t.trim() || /^\s*[#;]/.test(t)) return;
    const eq = t.indexOf('=');
    if (eq < 1) return;
    const key = t.slice(0, eq).trim();
    let raw = t.slice(eq + 1).replace(/^\s+/, '');
    let value = '';
    if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1);
      value = end === -1 ? raw.slice(1) : raw.slice(1, end);
    } else if (raw.startsWith('"')) {
      for (let j = 1; j < raw.length; j++) {
        const c = raw[j];
        if (c === '\\' && j + 1 < raw.length) { value += raw[++j]; continue; }
        if (c === '"') break;
        value += c;
      }
    } else {
      raw = raw.replace(/\s+$/, '');
      for (let j = 0; j < raw.length; j++) {
        const c = raw[j];
        if (c === '\\' && j + 1 < raw.length) { value += raw[++j]; continue; }
        value += c;
      }
    }
    vars.set(key, { value, line: i });
  });
  return { lines, vars };
}

// ── the code from CloudShell ─────────────────────────────────────────────────
// SGK1. + base64url(zlib(JSON)). zlib carries its own checksum, so a code that
// lost characters on the way from one window to the other fails here, loudly,
// instead of linking the wrong thing.
//   { v: 1, c: [ { l: label, k: [client names], a: [[id, name, logins 0|1, archived 0|1], …] } ] }
export function readCode(text) {
  const raw = String(text || '');
  const at = raw.indexOf(PREFIX);
  if (at === -1) {
    return { error: 'There is no code in that. Copy the whole line CloudShell printed — it ends with a long code starting SGK1. — and paste it again.' };
  }
  const b64 = (raw.slice(at + PREFIX.length).replace(/\s+/g, '').match(/^[A-Za-z0-9_-]+/) || [''])[0];
  let data;
  try {
    data = JSON.parse(zlib.inflateSync(Buffer.from(b64, 'base64url')).toString('utf8'));
  } catch {
    return { error: 'The code is cut short — part of it was lost when it was copied. Copy the whole line from CloudShell again.' };
  }
  if (data?.v !== 1 || !Array.isArray(data.c)) {
    return { error: 'That code is from a different version of the CloudShell step. Run the CloudShell step again.' };
  }
  const companies = data.c.map((c) => ({
    label: String(c?.l || '').trim(),
    names: [...new Set((Array.isArray(c?.k) ? c.k : []).map(String).filter((k) => k.trim()))],
    accounts: (Array.isArray(c?.a) ? c.a : [])
      .map((a) => ({
        id: String(a?.[0] || ''),
        name: String(a?.[1] || '').trim(),
        logins: a?.[2] === 1,
        archived: a?.[3] === 1,
      }))
      .filter((a) => isPortalId(a.id) && a.name),
  })).filter((c) => c.label && c.names.length && c.accounts.length);
  if (!companies.length) return { error: 'The code holds no company that is in the portal. Nothing to do.' };
  return { companies };
}

// ── the delivery system's client names ───────────────────────────────────────
const looseKey = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();

export function indexDelivery(rows) {
  const list = (rows || [])
    .map((r) => ({ name: String(r.partnerName ?? r.name ?? ''), orders: Number(r.orders) || 0 }))
    .filter((r) => r.name);
  const exact = new Map(list.map((r) => [r.name, r]));
  // Same name with different capitals or spacing. The busiest spelling wins,
  // which is the order partnerNames() returns them in.
  const loose = new Map();
  for (const r of list) if (!loose.has(looseKey(r.name))) loose.set(looseKey(r.name), r);
  return { exact, loose };
}

// ── one company ──────────────────────────────────────────────────────────────
/**
 * Decide one company's dashboard against the map as it stands now (`work`; the
 * caller applies each result before the next company, so later checks see this
 * run's own changes). `doneIds` holds the accounts this run has already set.
 *
 * Returns { action: 'ADD' | 'REPLACE' | 'MOVE' | 'SAME' | 'SKIP', entry, old,
 *           movedFrom, account, counts, why, notes }.
 */
export function planCompany(co, work, delivery, doneIds = new Set()) {
  const notes = [];
  const live = co.accounts.filter((a) => !a.archived);
  const usable = live.filter((a) => a.logins);
  const ids = new Set(co.accounts.map((a) => a.id));
  const listed = (list) => list.map((a) => `"${a.name}" (${accountText(a.id)})`).join(' and ');

  if (co.accounts.some((a) => doneIds.has(a.id))) {
    return { action: 'SKIP', why: 'its portal account was already set earlier in this run.' };
  }

  // 1. WHICH ACCOUNT.
  const pinned = work.filter((c) => ids.has(c.companyId));
  if (pinned.length > 1) {
    return {
      action: 'SKIP',
      why: `more than one of its portal accounts already has a dashboard (${pinned.map((c) => c.companyId).join(', ')}). Tell me which one is theirs.`,
    };
  }
  let account = null;
  let movedFrom = '';
  if (pinned.length === 1) {
    const cur = co.accounts.find((a) => a.id === pinned[0].companyId);
    // Where it is now is right if people log into it — or if nobody logs into any
    // of them yet, so there is nothing better to move it to.
    if (!cur.archived && (cur.logins || !usable.length)) account = cur;
    else if (usable.length === 1) { account = usable[0]; movedFrom = cur.id; }
    else if (!usable.length && live.length === 1) { account = live[0]; movedFrom = cur.id; }
    else if (!live.length) {
      return { action: 'SKIP', why: `its dashboard is on ${listed([cur])}, which is archived, and it has no other portal account. Restore it on the Companies page first.` };
    } else {
      return {
        action: 'SKIP',
        why: `its dashboard is on ${listed([cur])}, which ${cur.archived ? 'is archived' : 'nobody logs into'}, and `
          + (usable.length
            ? `people log into ${listed(usable)}.`
            : `nobody logs into its other accounts yet: ${listed(live)}.`)
          + ' Tell me which one is theirs.',
      };
    }
  } else if (live.length === 1) account = live[0];
  else if (usable.length === 1) account = usable[0];
  else if (!live.length) {
    return { action: 'SKIP', why: `its only portal account, ${listed(co.accounts)}, is archived. Restore it on the Companies page first.` };
  } else {
    return {
      action: 'SKIP',
      why: `the portal has ${live.length} accounts for it — ${listed(live)} — and ${usable.length ? 'people log into more than one' : 'nobody logs into any of them yet'}. Tell me which one is theirs.`,
    };
  }

  // A company with the same name already pinned to an account that is NOT one of
  // these — a testing copy, or an account since renamed — stays where it is.
  const known = [co.label, ...co.names, ...co.accounts.map((a) => a.name)];
  const sameCompany = (c) => known.some((n) => alike(n, c.name) || alike(n, c.companyId));
  let old = pinned[0] || null;
  if (!old) {
    const twin = work.find((c) => isPortalId(c.companyId) && !ids.has(c.companyId) && sameCompany(c));
    if (twin) {
      return {
        action: 'SKIP',
        why: `a company called "${twin.name}" already has a dashboard on another portal account (${accountText(twin.companyId)}), not one CloudShell listed. It was left where it is. Tell me which account is theirs.`,
      };
    }
    // An entry still on a short handle ("kove") is matched by name. Pin it now.
    old = work.find((c) => !isPortalId(c.companyId) && sameCompany(c)) || null;
  }

  // 2. WHICH ORDERS.
  const names = [];
  const counts = [];
  for (const k of co.names) {
    const hit = delivery.exact.get(k) || delivery.loose.get(looseKey(k));
    if (!hit) return { action: 'SKIP', why: `its client name "${k}" is not in the delivery system.` };
    if (hit.name !== k) notes.push(`"${k}" is written "${hit.name}" in the delivery system, so it is used as written there.`);
    if (!names.includes(hit.name)) { names.push(hit.name); counts.push(hit.orders); }
  }
  // A client name belongs to ONE company — two owners means two companies see the
  // same orders.
  const owners = new Map();
  for (const c of work) if (c !== old) for (const k of keysOf(c)) owners.set(k, c);
  const taken = names.find((k) => owners.has(k));
  if (taken) {
    const o = owners.get(taken);
    return {
      action: 'SKIP',
      why: `"${taken}" already belongs to ${o.name || o.companyId} (${o.companyId}). Two companies would see the same orders, so it was left alone. Tell me which is right.`,
    };
  }

  const entry = {
    ...(old || {}),
    companyId: account.id,
    name: account.name,
    sqlKey: names.length === 1 ? names[0] : names,
    // Matched by its id, so no email domain is needed — and none is guessed: a
    // wrong domain would hand these figures to strangers.
    domains: old?.domains || [],
    emails: old?.emails || [],
  };
  const sig = (c) => JSON.stringify([c.companyId, c.name, [...keysOf(c)].sort(), c.domains || [], c.emails || []]);
  const base = { entry, old, account, counts, notes };
  if (old && sig(old) === sig(entry)) return { action: 'SAME', ...base };
  return { action: movedFrom ? 'MOVE' : old ? 'REPLACE' : 'ADD', movedFrom, ...base };
}

// ── the whole run ────────────────────────────────────────────────────────────
async function main() {
  let text = process.argv.slice(2).join(' ');
  if (!text.includes(PREFIX)) {
    const rl0 = readline.createInterface({ input: stdin, output: stdout });
    text = await rl0.question('Paste the line CloudShell printed, then press Enter: ');
    rl0.close();
  }
  const code = readCode(text);
  if (code.error) stop(`${code.error} Nothing was changed.`);

  if (!fs.existsSync(ENVF)) stop(`${ENVF} is missing. Nothing was changed.`);
  const original = fs.readFileSync(ENVF, 'utf8');
  const { lines, vars } = parseEnv(original);
  for (const [k, v] of vars) process.env[k] = v.value;
  let map = [];
  try {
    map = JSON.parse(vars.get('CLIENT_MAP')?.value || '[]');
    if (!Array.isArray(map)) throw new Error('not a list');
  } catch (e) {
    stop(`CLIENT_MAP in ${ENVF} is not valid JSON (${e.message}). Nothing was changed.`);
  }

  say(`\n=== LINKING ${plural(code.companies.length, 'COMPANY', 'COMPANIES')} ===`);
  say(`  ${plural(map.length, 'company already has', 'companies already have')} a dashboard. Any not in this run stay exactly as they are.`);
  say('  Reading the client names in the delivery system…');
  let rows;
  try {
    const Q = await import(path.join(APP, 'queries.js'));
    rows = await Q.partnerNames();
  } catch (e) {
    stop(`Could not read the delivery system: ${e?.message || e}. Nothing was changed.`);
  }
  const delivery = indexDelivery(rows);

  // Everything works on a COPY. The file is written only after the last yes.
  const work = map.map((c) => ({ ...c }));
  const doneIds = new Set();
  const results = [];
  for (const co of code.companies) {
    const r = planCompany(co, work, delivery, doneIds);
    r.co = co;
    if (r.action === 'ADD') work.push(r.entry);
    if (r.action === 'REPLACE' || r.action === 'MOVE') work[work.indexOf(r.old)] = r.entry;
    if (r.entry) doneIds.add(r.entry.companyId);
    results.push(r);
  }
  const changes = results.filter((r) => ['ADD', 'REPLACE', 'MOVE'].includes(r.action));
  const skipped = results.filter((r) => r.action === 'SKIP');

  // What will be saved.
  say('\n=== WHAT WILL BE SAVED ===');
  const showOrders = (r) => keysOf(r.entry).map((k, i) => `${k} (${count(r.counts[i])} orders)`).join(' + ');
  for (const r of results) {
    const title = r.entry ? r.entry.name : r.co.label;
    if (r.action === 'SKIP') {
      say(`\n  SKIPPED    ${title}`);
      say(`    ${r.why}`);
      continue;
    }
    if (r.action === 'SAME') {
      say(`\n  NO CHANGE  ${title} — already linked exactly like this: ${showOrders(r)}`);
      continue;
    }
    say(`\n  ${{ ADD: 'ADDING', REPLACE: 'REPLACING', MOVE: 'MOVING' }[r.action].padEnd(10)} ${title}`);
    say(`    portal account: ${accountText(r.account.id)} · ${r.account.logins ? 'people log into it' : 'nobody logs into it yet'}`);
    if (r.action === 'MOVE') say(`    moved from:     ${accountText(r.movedFrom)} — the account nobody can use`);
    if (r.old && keysOf(r.old).join() !== keysOf(r.entry).join()) say(`    orders were:    ${keysOf(r.old).join(' + ')}`);
    say(`    orders from:    ${showOrders(r)}`);
    for (const n of r.notes) say(`    note: ${n}`);
  }

  if (!changes.length) {
    if (skipped.length) stop(`Nothing to save — ${plural(skipped.length, 'company was', 'companies were')} skipped, for the reasons above. Nothing was changed.`);
    say('\n✔ Nothing to change — every company in the code is already linked exactly like this.');
    process.exit(0);
  }

  const rl = readline.createInterface({ input: stdin, output: stdout });
  const go = (await rl.question(`\nSave ${changes.length === 1 ? 'this' : `these ${changes.length}`} and restart the dashboards? (y/n): `)).trim().toLowerCase();
  rl.close();
  if (go !== 'y') stop('Stopped. Nothing was changed.');

  // Write it — CLIENT_MAP only, every other line exactly as it was.
  const json = JSON.stringify(work);
  if (json.includes('\\') || json.includes('\n')) stop('A name contains a character the settings file cannot hold. Nothing was changed.');
  const cm = vars.get('CLIENT_MAP');
  const out = [...lines];
  if (cm) out[cm.line] = `CLIENT_MAP=${json}`;
  else out.splice(out.length && out[out.length - 1] === '' ? out.length - 1 : out.length, 0, `CLIENT_MAP=${json}`);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const backup = `${ENVF}.bak-${stamp}`;
  const st = fs.statSync(ENVF);
  fs.copyFileSync(ENVF, backup);
  fs.chmodSync(backup, 0o600);
  const tmp = `${ENVF}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, out.join('\n'), { mode: st.mode & 0o777 });
  fs.chownSync(tmp, st.uid, st.gid);
  fs.renameSync(tmp, ENVF);
  say(`\nSaved. The old file is kept as ${backup}`);
  const putBack = (why) => {
    fs.copyFileSync(backup, ENVF);
    fs.chmodSync(ENVF, st.mode & 0o777);
    fs.chownSync(ENVF, st.uid, st.gid);
    stop(`${why}\nThe old settings file has been put back. The dashboards were NOT restarted.`);
  };

  // Prove the lockdown with the code that will actually run.
  say('\n=== LOCKDOWN CHECK ===');
  const plan = {
    changed: changes.map(({ entry, movedFrom }) => ({
      id: entry.companyId,
      name: entry.name,
      // A same-name company made later gets the slug of today's name; one made
      // earlier carries the slug that is in this id. Both are tried. A dashboard
      // that moved must not answer to its old account any more either.
      twins: [...new Set([slugOf(entry.name), entry.companyId.split('-')[0]])].map((s) => `${s}-zzzzzzzzzzzzzz`)
        .concat(movedFrom ? [movedFrom] : []),
    })),
    pinned: work.filter((c) => isPortalId(c.companyId)).map((c) => c.companyId),
  };
  const probe = `
    const { resolveCompany } = await import(${JSON.stringify(path.join(APP, 'clients.js'))});
    const P = JSON.parse(process.env.LOCKDOWN_PLAN);
    const grp = String(process.env.SGK_GROUP || '').trim();
    const dom = String(process.env.SGK_DOMAINS || 'sgkhomedelivery.co.uk').split(',').map((s) => s.trim()).filter(Boolean)[0] || 'sgkhomedelivery.co.uk';
    const staff = { email: 'lockdown-check@' + dom, groups: grp ? [grp] : [] };
    let isStaff = false;
    try { isStaff = resolveCompany(staff).staff === true; } catch {}
    const client = (id) => { try { return resolveCompany({ email: 'lockdown-check@example.invalid', groups: ['company_' + id] }).company?.companyId ?? null; } catch { return null; } };
    const sgk = (id, name) => { try { return resolveCompany(staff, { companyId: id, companyName: name }).company?.companyId ?? null; } catch { return null; } };
    console.log(JSON.stringify({
      staff: isStaff,
      changed: P.changed.map((c) => ({
        own: client(c.id),
        twins: c.twins.map((t) => client(t)),
        stranger: client('somebodyelse-zzzzzzzzzzzzzz'),
        sgkOwn: isStaff ? sgk(c.id, c.name) : null,
        sgkTwins: isStaff ? c.twins.map((t) => sgk(t, c.name)) : [],
      })),
      pinned: P.pinned.map((id) => client(id)),
    }));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: APP, encoding: 'utf8', env: { ...process.env, CLIENT_MAP: json, LOCKDOWN_PLAN: JSON.stringify(plan) },
  });
  let r = null;
  try { r = JSON.parse(String(run.stdout).trim().split('\n').pop()); } catch { /* reported below */ }
  if (!r || !Array.isArray(r.changed)) putBack(`The check could not run: ${String(run.stderr || run.stdout).slice(0, 400)}`);
  const pass = (ok, text) => { say(`  ${ok ? 'PASS' : 'FAIL'}  ${text}`); return ok; };
  let allOk = true;
  let oldCode = false;
  plan.changed.forEach((c, i) => {
    const x = r.changed[i];
    const twinLeak = x.twins.some((t) => t === c.id) || (r.staff && x.sgkTwins.some((t) => t === c.id));
    if (twinLeak) oldCode = true;
    const ok = x.own === c.id && !twinLeak && x.stranger !== c.id && (!r.staff || x.sgkOwn === c.id);
    allOk = pass(ok, `${c.name}: its own login sees it; a same-name company and an unrelated one do not`) && allOk;
  });
  const pinnedOk = plan.pinned.every((id, i) => r.pinned[i] === id);
  allOk = pass(pinnedOk, `each of the ${plan.pinned.length} companies pinned to its id gets its own dashboard`) && allOk;
  if (!r.staff) say('  (SGK\'s own view was not checked — this box does not recognise an SGK login.)');
  if (!allOk) {
    putBack(oldCode
      ? 'The code on this box is out of date — it still matches companies by name. Update it first, then run this again.'
      : 'The lockdown check failed.');
  }

  // Restart and make sure it answers.
  say('\nRestarting the dashboards…');
  const restart = spawnSync('systemctl', ['restart', SERVICE], { encoding: 'utf8' });
  if (restart.status !== 0) stop(`The restart failed: ${restart.stderr}`);
  const port = process.env.PORT || 8080;
  let health = null;
  for (let i = 0; i < 20 && !health; i++) {
    await new Promise((res) => setTimeout(res, 1000));
    try {
      const h = await fetch(`http://127.0.0.1:${port}/health`);
      if (h.ok) health = await h.json();
    } catch { /* still starting */ }
  }
  if (!health) stop(`The service did not answer after the restart. Run:  sudo journalctl -u ${SERVICE} -n 50`);
  say(`  The service is running · database: ${health.db} · companies with a dashboard: ${health.clients}`);
  const names = changes.map((c) => c.entry.name);
  say(`\n✔ DONE — ${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} live. Each one's Dashboard in the portal shows it now.`);
  if (skipped.length) {
    say(`\nNot linked (${skipped.length}):`);
    for (const s of skipped) say(`  • ${s.co.label} — ${s.why}`);
  }
  process.exit(0);
}

// Run only when started as a script, so the pieces above can be imported.
const startedAsScript = (() => {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(HERE); } catch { return false; }
})();
if (startedAsScript) main().catch((e) => stop(e?.stack || e?.message || String(e)));
