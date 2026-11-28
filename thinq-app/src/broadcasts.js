// WhatsApp group broadcasts: one message sent individually (one-to-one) to each member of a group, from the
// person's own linked WhatsApp.
//
// The AI only drafts it (draft_group_broadcast): the member list and message wait in Approvals, and nothing goes
// out until the person taps Send there. Then messages go out slowly, one at a time, because WhatsApp restricts
// numbers that send the same message to many people at once:
//   - one message every 25-60 seconds (random), at most BROADCAST_DAILY_LIMIT a day per person (default 60);
//     anything over the limit continues the next day,
//   - "{name}" in the message becomes each person's first name, so no two messages are quite the same,
//   - people who have written "stop" to the person on WhatsApp are skipped,
//   - it pauses while WhatsApp isn't connected, and can be stopped any time.
import { query, one } from "./db.js";
import { id } from "./secrets.js";
import * as store from "./store.js";
import { sendToMember, whatsappConnected } from "./whatsapp-sync.js";
import { notify } from "./notify.js";

export const DAILY_LIMIT = Math.max(1, Number(process.env.BROADCAST_DAILY_LIMIT || 60));
const MIN_GAP_S = Math.max(5, Number(process.env.BROADCAST_MIN_GAP_S || 25));
const MAX_GAP_S = Math.max(MIN_GAP_S, Number(process.env.BROADCAST_MAX_GAP_S || 60));
export const MAX_RECIPIENTS = 500;
const STOP_WORDS = "^(stop|unsubscribe|opt ?out|remove me)\\y"; // Postgres regex: \\y is a word boundary (\\b means backspace there)

export class BroadcastError extends Error { userFacing = true; }

let schemaReady = false;
async function ensureSchema() {
  if (schemaReady) return;
  await query(`create table if not exists broadcasts (
    id text primary key,
    user_id text not null references users(id) on delete cascade,
    approval_id text,
    group_jid text,
    group_name text,
    text text not null,
    status text not null default 'sending',
    total integer not null default 0,
    sent integer not null default 0,
    skipped integer not null default 0,
    failed integer not null default 0,
    next_at timestamptz not null default now(),
    note text,
    created_at timestamptz not null default now(),
    finished_at timestamptz
  )`);
  await query(`create table if not exists broadcast_recipients (
    broadcast_id text not null references broadcasts(id) on delete cascade,
    position integer not null,
    jid text not null,
    name text,
    status text not null default 'pending',
    error text,
    sent_at timestamptz,
    primary key (broadcast_id, position)
  )`);
  await query(`create index if not exists broadcasts_due on broadcasts(next_at) where status = 'sending'`);
  schemaReady = true;
}

// "Hi {name}, ..." -> "Hi Priya, ..." (or "Hi, ..." when WhatsApp doesn't know the name).
export function personalize(text, name) {
  const first = String(name || "").trim().split(/\s+/)[0] || "";
  return String(text)
    .replace(/\{\s*(first\s*name|firstname|name)\s*\}/gi, first)
    .replace(/(^|\n)(Hi|Hello|Hey|Dear)\s+,/gi, "$1$2,")
    .replace(/ {2,}/g, " ")
    .replace(/ ([,.!?])/g, "$1")
    .trim();
}

export const broadcastOut = (b) => b && ({
  id: b.id, approvalId: b.approval_id, group: b.group_name, status: b.status, total: b.total, sent: b.sent, skipped: b.skipped,
  failed: b.failed, nextAt: b.next_at, note: b.note, createdAt: b.created_at, finishedAt: b.finished_at,
});

// Called when the person taps Send on the approval (never by the AI).
export async function startBroadcast(user, approval) {
  await ensureSchema();
  const p = approval.payload || {};
  const people = (p.recipients || []).filter((r) => r?.jid).slice(0, MAX_RECIPIENTS);
  if (!people.length) throw new BroadcastError("There's nobody to send this to.");
  if (!String(p.text || "").trim()) throw new BroadcastError("The message is empty.");
  if (!whatsappConnected(user.id)) throw new BroadcastError("Your WhatsApp isn't connected to Thinq right now. Check the WhatsApp chats card in the sidebar, then try again.");
  const b = await one(`insert into broadcasts (id, user_id, approval_id, group_jid, group_name, text, total) values ($1,$2,$3,$4,$5,$6,$7) returning *`,
    [id("bc"), user.id, approval.id, p.groupJid || null, p.group || null, String(p.text).slice(0, 4000), people.length]);
  for (const [i, r] of people.entries()) {
    await query(`insert into broadcast_recipients (broadcast_id, position, jid, name) values ($1,$2,$3,$4)`, [b.id, i, String(r.jid), r.name ? String(r.name).slice(0, 120) : null]);
  }
  await store.logAction(user.id, "broadcast_started", { id: b.id, total: people.length });
  setTimeout(() => runDue().catch(() => {}), 500);
  return broadcastOut(b);
}

export async function getBroadcast(userId, broadcastId) {
  await ensureSchema();
  return broadcastOut(await one(`select * from broadcasts where id = $1 and user_id = $2`, [broadcastId, userId]));
}
export async function listBroadcasts(userId) {
  await ensureSchema();
  return (await query(`select * from broadcasts where user_id = $1 and (status in ('sending','waiting') or created_at > now() - interval '7 days') order by created_at desc limit 20`, [userId])).map(broadcastOut);
}
export async function stopBroadcast(userId, broadcastId) {
  await ensureSchema();
  const b = await one(`update broadcasts set status = 'stopped', finished_at = now(), note = 'Stopped by you' where id = $1 and user_id = $2 and status in ('sending','waiting') returning *`, [broadcastId, userId]);
  if (!b) throw new BroadcastError("That broadcast isn't sending any more.");
  await store.logAction(userId, "broadcast_stopped", { id: b.id, sent: b.sent });
  return broadcastOut(b);
}

// How many broadcast messages this person has sent in the last 24 hours (across all their broadcasts).
const sentToday = async (userId) => (await one(`select count(*)::int as n from broadcast_recipients r join broadcasts b on b.id = r.broadcast_id
  where b.user_id = $1 and r.status = 'sent' and r.sent_at > now() - interval '24 hours'`, [userId])).n;

const gapSeconds = () => MIN_GAP_S + Math.random() * (MAX_GAP_S - MIN_GAP_S);

async function finish(b, note) {
  const done = await one(`update broadcasts set status = 'done', finished_at = now(), note = $2 where id = $1 and status in ('sending','waiting') returning *`, [b.id, note]);
  if (done) await notify(b.user_id, { title: `Broadcast to ${b.group_name || "your group"} finished`, body: note, url: "/app#approvals", tag: `broadcast-${b.id}` }, "reminder").catch(() => 0);
}

// Sends the next message of each broadcast whose turn has come.
async function runDue() {
  await ensureSchema();
  const due = await query(`select * from broadcasts where status in ('sending','waiting') and next_at <= now() order by next_at limit 10`);
  for (const b of due) {
    // claim this turn, so two runs never send the same message
    const claimed = await one(`update broadcasts set next_at = now() + interval '2 minutes' where id = $1 and next_at = $2 returning id`, [b.id, b.next_at]);
    if (!claimed) continue;
    if (!whatsappConnected(b.user_id)) {
      await query(`update broadcasts set status = 'waiting', note = 'Paused: WhatsApp isn''t connected. It carries on when it is.', next_at = now() + interval '1 minute' where id = $1`, [b.id]);
      continue;
    }
    if ((await sentToday(b.user_id)) >= DAILY_LIMIT) {
      await query(`update broadcasts set status = 'waiting', note = $2, next_at = now() + interval '30 minutes' where id = $1`,
        [b.id, `Paused at today's limit of ${DAILY_LIMIT} messages, to keep your number safe. It carries on automatically.`]);
      continue;
    }
    const r = await one(`select * from broadcast_recipients where broadcast_id = $1 and status = 'pending' order by position limit 1`, [b.id]);
    if (!r) { await finish(b, `Sent to ${b.sent} of ${b.total}${b.skipped ? `, ${b.skipped} skipped` : ""}${b.failed ? `, ${b.failed} couldn't be sent` : ""}.`); continue; }
    const optedOut = await one(`select 1 from wa_messages where user_id = $1 and jid = $2 and not from_me and lower(trim(text)) ~ $3 limit 1`, [b.user_id, r.jid, STOP_WORDS]);
    if (optedOut) {
      await query(`update broadcast_recipients set status = 'skipped', error = 'Asked you to stop messaging them' where broadcast_id = $1 and position = $2`, [b.id, r.position]);
      await query(`update broadcasts set skipped = skipped + 1, status = 'sending', note = null, next_at = now() where id = $1`, [b.id]);
      continue;
    }
    try {
      await sendToMember(b.user_id, r.jid, personalize(b.text, r.name));
      await query(`update broadcast_recipients set status = 'sent', sent_at = now() where broadcast_id = $1 and position = $2`, [b.id, r.position]);
      await query(`update broadcasts set sent = sent + 1, status = 'sending', note = null, next_at = now() + make_interval(secs => $2) where id = $1`, [b.id, gapSeconds()]);
    } catch (err) {
      await query(`update broadcast_recipients set status = 'failed', error = $3 where broadcast_id = $1 and position = $2`, [b.id, r.position, String(err.message || err).slice(0, 200)]);
      await query(`update broadcasts set failed = failed + 1, next_at = now() + make_interval(secs => $2) where id = $1`, [b.id, gapSeconds()]);
      console.warn(`[broadcast] ${b.id} couldn't send to one member: ${err.message}`);
    }
  }
}

export function startBroadcastWorker() {
  setInterval(() => runDue().catch((e) => console.warn("[broadcast]", e.message)), 5_000);
}
export { runDue as _runDue };
