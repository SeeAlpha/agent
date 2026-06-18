import { getDb, tx } from './db.js';

// Domain read/write layer for the agent database: messages, profiles, AP ledger,
// badges, and activity log. Low-level *Raw helpers run without their own transaction
// so callers already inside tx() can reuse them without nesting BEGIN.

/** AP points awarded on a user's first interaction with the agent. */
const FIRST_CONTACT_AP = 100;

/** AP points awarded for a daily check-in, granted once per local calendar day. */
const DAILY_CHECKIN_AP = 3;

/** Shape of a persisted message row (camelCase mirrors the DB schema). */
export interface MessageRow {
  messageId: string;
  chatId: string;
  senderOpenId: string;
  senderIdType?: string;
  senderType?: string;
  senderTenantKey?: string;
  senderName: string;
  msgType: string;
  text: string;
  mentions: string[];
  threadId?: string;
  threadMessagePosition?: number;
  messagePosition?: number;
  createTime: number;
  updated?: boolean;
  deleted?: boolean;
  raw?: string;
}

/** Upsert a chat record; creates the row on first contact and refreshes mutable fields on conflict. */
export function upsertChat(c: {
  chatId: string;
  name?: string;
  chatType?: string;
  chatMode?: string;
  external?: boolean;
  tenantKey?: string;
  larkProfile?: string;
}): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO chats(chat_id, name, chat_type, chat_mode, external, tenant_key, lark_profile)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET
      name         = CASE WHEN excluded.name <> '' THEN excluded.name ELSE chats.name END,
      external     = excluded.external,
      tenant_key   = CASE WHEN excluded.tenant_key IS NOT NULL THEN excluded.tenant_key ELSE chats.tenant_key END,
      lark_profile = CASE WHEN excluded.lark_profile IS NOT NULL THEN excluded.lark_profile ELSE chats.lark_profile END,
      updated_at   = unixepoch()
  `).run(
    c.chatId,
    c.name ?? '',
    c.chatType ?? null,
    c.chatMode ?? null,
    c.external ? 1 : 0,
    c.tenantKey ?? null,
    c.larkProfile ?? null,
  );
}

/**
 * Insert a message row, ensuring the parent chat exists first.
 * Returns true when the row was newly inserted (false when already present).
 */
export function insertMessage(m: MessageRow): boolean {
  const db = getDb();
  // Satisfy the foreign key: create a placeholder chat row if it does not exist yet.
  db.prepare('INSERT OR IGNORE INTO chats(chat_id) VALUES(?)').run(m.chatId);
  const result = db.prepare(`
    INSERT OR IGNORE INTO messages(
      message_id, chat_id, sender_open_id, sender_id_type, sender_type,
      sender_tenant_key, sender_name, msg_type, text, mentions,
      thread_id, thread_message_position, message_position,
      create_time, updated, deleted, raw
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    m.messageId,
    m.chatId,
    m.senderOpenId,
    m.senderIdType ?? null,
    m.senderType ?? null,
    m.senderTenantKey ?? null,
    m.senderName,
    m.msgType,
    m.text,
    JSON.stringify(m.mentions),
    m.threadId ?? null,
    m.threadMessagePosition ?? null,
    m.messagePosition ?? null,
    Number.isFinite(m.createTime) ? Math.trunc(m.createTime) : 0,
    m.updated ? 1 : 0,
    m.deleted ? 1 : 0,
    m.raw ?? null,
  );
  return (result.changes as number) > 0;
}

/** Map a raw DB row (snake_case keys, numeric booleans) back to a MessageRow. */
function rowToMessage(row: Record<string, unknown>): MessageRow {
  return {
    messageId: row['message_id'] as string,
    chatId: row['chat_id'] as string,
    senderOpenId: (row['sender_open_id'] as string) ?? '',
    senderIdType: (row['sender_id_type'] as string | null) ?? undefined,
    senderType: (row['sender_type'] as string | null) ?? undefined,
    senderTenantKey: (row['sender_tenant_key'] as string | null) ?? undefined,
    senderName: (row['sender_name'] as string) ?? '',
    msgType: (row['msg_type'] as string) ?? 'text',
    text: (row['text'] as string) ?? '',
    mentions: (() => {
      try { return JSON.parse((row['mentions'] as string) ?? '[]') as string[]; }
      catch { return []; }
    })(),
    threadId: (row['thread_id'] as string | null) ?? undefined,
    threadMessagePosition: (row['thread_message_position'] as number | null) ?? undefined,
    messagePosition: (row['message_position'] as number | null) ?? undefined,
    createTime: (row['create_time'] as number) ?? 0,
    updated: Boolean(row['updated']),
    deleted: Boolean(row['deleted']),
    raw: (row['raw'] as string | null) ?? undefined,
  };
}

/**
 * Full-text search over persisted messages using the trigram FTS5 index.
 * When the query is empty, returns the most recent rows by create_time instead.
 */
export function searchMessages(query: string, limit = 20): MessageRow[] {
  const db = getDb();
  if (!query.trim()) {
    const rows = db.prepare(
      'SELECT * FROM messages ORDER BY create_time DESC LIMIT ?'
    ).all(limit) as Record<string, unknown>[];
    return rows.map(rowToMessage);
  }
  // Wrap the query as a quoted FTS5 string literal so arbitrary user input (which may
  // contain MATCH operators or punctuation) is treated as a plain phrase, not query syntax.
  const phrase = `"${query.replace(/"/g, '""')}"`;
  const rows = db.prepare(`
    SELECT m.* FROM messages_fts f
    JOIN messages m ON m.rowid = f.rowid
    WHERE messages_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `).all(phrase, limit) as Record<string, unknown>[];
  return rows.map(rowToMessage);
}

/**
 * Return the messages of a single thread (topic), oldest→newest, for feeding the agent the
 * conversation backstory. The bot only receives @-mentioned events, but the user-poll path
 * captures the whole thread (including the original post that mentioned someone else), so this
 * query is what surfaces that missing context. An optional excludeMessageId drops the current
 * message (it is appended separately as "用户最新消息").
 */
export function getThreadContext(
  threadId: string,
  opts: { limit?: number; excludeMessageId?: string } = {}
): MessageRow[] {
  if (!threadId) return [];
  const limit = opts.limit ?? 15;
  const rows = getDb().prepare(
    `SELECT * FROM messages
       WHERE thread_id = ? AND deleted = 0 AND (? IS NULL OR message_id <> ?)
       ORDER BY create_time DESC LIMIT ?`
  ).all(threadId, opts.excludeMessageId ?? null, opts.excludeMessageId ?? null, limit) as Record<string, unknown>[];
  return rows.map(rowToMessage).reverse(); // oldest→newest
}

/**
 * Return the most recent messages of a chat, oldest→newest. Used as a fallback context window for
 * non-topic chats (which have no thread_id). An optional excludeMessageId drops the current message.
 */
export function getRecentChatMessages(
  chatId: string,
  opts: { limit?: number; excludeMessageId?: string } = {}
): MessageRow[] {
  if (!chatId) return [];
  const limit = opts.limit ?? 8;
  const rows = getDb().prepare(
    `SELECT * FROM messages
       WHERE chat_id = ? AND deleted = 0 AND (? IS NULL OR message_id <> ?)
       ORDER BY create_time DESC LIMIT ?`
  ).all(chatId, opts.excludeMessageId ?? null, opts.excludeMessageId ?? null, limit) as Record<string, unknown>[];
  return rows.map(rowToMessage).reverse(); // oldest→newest
}

/** Return a user's profile record, or null if the user has never been seen. */
export function getProfile(
  openId: string
): { openId: string; name: string; apBalance: number; level: number; firstSeen: number; lastSeen: number } | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM profiles WHERE open_id = ?').get(openId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    openId: row['open_id'] as string,
    name: (row['name'] as string) ?? '',
    apBalance: (row['ap_balance'] as number) ?? 0,
    level: (row['level'] as number) ?? 1,
    firstSeen: (row['first_seen'] as number) ?? 0,
    lastSeen: (row['last_seen'] as number) ?? 0,
  };
}

/**
 * Upsert a user profile without an enclosing transaction.
 * Preserves the existing name when the supplied name is empty.
 */
export function upsertProfileRaw(openId: string, name?: string): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO profiles(open_id, name) VALUES (?, ?)
    ON CONFLICT(open_id) DO UPDATE SET
      name      = CASE WHEN excluded.name <> '' THEN excluded.name ELSE profiles.name END,
      last_seen = unixepoch()
  `).run(openId, name ?? '');
}

/**
 * Append one row to the activities log without an enclosing transaction.
 * Payload objects are serialised to JSON; null is stored as SQL NULL.
 */
export function recordActivityRaw(
  type: string,
  actorOpenId: string | null,
  chatId: string | null,
  refMessageId: string | null,
  payload?: object | null,
): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO activities(type, actor_open_id, chat_id, ref_message_id, payload)
    VALUES (?, ?, ?, ?, ?)
  `).run(type, actorOpenId ?? null, chatId ?? null, refMessageId ?? null, payload != null ? JSON.stringify(payload) : null);
}

/** Append one row to the activities log inside a transaction. */
export function recordActivity(
  type: string,
  actorOpenId: string | null,
  chatId: string | null,
  refMessageId: string | null,
  payload?: object | null,
): void {
  tx(() => recordActivityRaw(type, actorOpenId, chatId, refMessageId, payload));
}

/**
 * Credit or debit AP points for a user.
 * Ensures the profile row exists, appends a ledger entry, and updates the balance atomically.
 * Returns the new balance.
 */
export function grantAp(openId: string, delta: number, reason: string, refMessageId?: string): number {
  return tx(() => {
    const db = getDb();
    upsertProfileRaw(openId);
    db.prepare(`
      INSERT INTO ap_ledger(user_open_id, delta, reason, ref_message_id)
      VALUES (?, ?, ?, ?)
    `).run(openId, delta, reason, refMessageId ?? null);
    db.prepare('UPDATE profiles SET ap_balance = ap_balance + ? WHERE open_id = ?').run(delta, openId);
    const row = db.prepare('SELECT ap_balance FROM profiles WHERE open_id = ?').get(openId) as { ap_balance: number };
    return row.ap_balance;
  });
}

/**
 * Award a badge to a user.
 * Returns true when newly granted; false when the user already holds the badge.
 */
export function awardBadge(openId: string, badgeId: string, ref?: string): boolean {
  return tx(() => {
    const db = getDb();
    upsertProfileRaw(openId);
    const result = db.prepare(`
      INSERT OR IGNORE INTO user_badges(user_open_id, badge_id, ref) VALUES (?, ?, ?)
    `).run(openId, badgeId, ref ?? null);
    return (result.changes as number) > 0;
  });
}

/** Upsert a badge definition; updates name, description, and emoji on conflict. */
export function upsertBadge(b: {
  badgeId: string;
  name: string;
  description?: string;
  emoji?: string;
}): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO badges(badge_id, name, description, emoji) VALUES (?, ?, ?, ?)
    ON CONFLICT(badge_id) DO UPDATE SET
      name        = excluded.name,
      description = excluded.description,
      emoji       = excluded.emoji
  `).run(b.badgeId, b.name, b.description ?? '', b.emoji ?? '');
}

/**
 * List badges.
 * With openId: returns that user's earned badges (joined from user_badges).
 * Without: returns the full badge catalogue.
 */
export function listBadges(
  openId?: string
): Array<{ badgeId: string; name: string; description: string; emoji: string; awardedAt?: number }> {
  const db = getDb();
  if (openId) {
    const rows = db.prepare(`
      SELECT b.badge_id, b.name, b.description, b.emoji, ub.awarded_at
      FROM user_badges ub
      JOIN badges b ON b.badge_id = ub.badge_id
      WHERE ub.user_open_id = ?
      ORDER BY ub.awarded_at DESC
    `).all(openId) as Record<string, unknown>[];
    return rows.map((r) => ({
      badgeId: r['badge_id'] as string,
      name: r['name'] as string,
      description: (r['description'] as string) ?? '',
      emoji: (r['emoji'] as string) ?? '',
      awardedAt: r['awarded_at'] as number,
    }));
  }
  const rows = db.prepare('SELECT badge_id, name, description, emoji FROM badges ORDER BY created_at').all() as Record<string, unknown>[];
  return rows.map((r) => ({
    badgeId: r['badge_id'] as string,
    name: r['name'] as string,
    description: (r['description'] as string) ?? '',
    emoji: (r['emoji'] as string) ?? '',
  }));
}

/** Return the top-N users ordered by AP balance descending. */
export function leaderboard(limit = 10): Array<{ openId: string; name: string; apBalance: number }> {
  const db = getDb();
  const rows = db.prepare(`
    SELECT open_id, name, ap_balance FROM profiles
    ORDER BY ap_balance DESC
    LIMIT ?
  `).all(limit) as Record<string, unknown>[];
  return rows.map((r) => ({
    openId: r['open_id'] as string,
    name: (r['name'] as string) ?? '',
    apBalance: (r['ap_balance'] as number) ?? 0,
  }));
}

/**
 * Deduct AP from a user's balance for a paid action.
 * Ensures the profile exists first; returns false without writing any data when the
 * balance is insufficient. On success writes one ledger debit and updates the balance.
 */
export function spendAp(openId: string, cost: number, reason: string, refMessageId?: string): boolean {
  return tx(() => {
    const db = getDb();
    ensureProfileRaw(openId);
    const row = db.prepare('SELECT ap_balance FROM profiles WHERE open_id = ?').get(openId) as { ap_balance: number } | undefined;
    const balance = row?.ap_balance ?? 0;
    if (balance < cost) return false;
    db.prepare(`
      INSERT INTO ap_ledger(user_open_id, delta, reason, ref_message_id)
      VALUES (?, ?, ?, ?)
    `).run(openId, -cost, reason, refMessageId ?? null);
    db.prepare('UPDATE profiles SET ap_balance = ap_balance - ? WHERE open_id = ?').run(cost, openId);
    return true;
  });
}

/**
 * Bring all users whose AP balance is below the daily floor up to that floor.
 * Writes one ledger credit per affected user and returns the count of users updated.
 */
export function resetDailyApFloor(floor = 10): { affected: number } {
  return tx(() => {
    const db = getDb();
    const rows = db.prepare('SELECT open_id, ap_balance FROM profiles WHERE ap_balance < ?').all(floor) as Array<{ open_id: string; ap_balance: number }>;
    for (const r of rows) {
      const delta = floor - r.ap_balance;
      db.prepare(`
        INSERT INTO ap_ledger(user_open_id, delta, reason)
        VALUES (?, ?, ?)
      `).run(r.open_id, delta, 'daily_floor_reset');
      db.prepare('UPDATE profiles SET ap_balance = ? WHERE open_id = ?').run(floor, r.open_id);
    }
    return { affected: rows.length };
  });
}

/**
 * Grant AP to a user as a task completion reward.
 * Delegates to grantAp with a task-prefixed reason tag; returns the new balance.
 * Reserved as an interface for the task system.
 */
export function rewardTask(openId: string, taskId: string, amount: number): number {
  return grantAp(openId, amount, `task:${taskId}`);
}

/**
 * Retrieve messages sent by a specific user, ordered by most recent first.
 * An optional sinceUnix timestamp (Unix seconds) filters to messages at or after that time.
 */
export function getMessagesByUser(openId: string, limit = 50, sinceUnix?: number): MessageRow[] {
  const db = getDb();
  if (sinceUnix !== undefined) {
    const rows = db.prepare(
      'SELECT * FROM messages WHERE sender_open_id = ? AND create_time >= ? ORDER BY create_time DESC LIMIT ?'
    ).all(openId, sinceUnix, limit) as Record<string, unknown>[];
    return rows.map(rowToMessage);
  }
  const rows = db.prepare(
    'SELECT * FROM messages WHERE sender_open_id = ? ORDER BY create_time DESC LIMIT ?'
  ).all(openId, limit) as Record<string, unknown>[];
  return rows.map(rowToMessage);
}

/**
 * Build a short AP status footer for appending to agent replies.
 * Shows the balance transition for the action just performed as "before → after (delta)",
 * where delta is the signed AP change (negative for a cost, positive for a gain). Returns a
 * pre-formatted two-line string (leading blank line included) ready for direct concatenation;
 * a missing profile is initialized first so the balance is always real.
 */
export function buildStatusFooter(openId: string, delta: number): string {
  const profile = getProfile(openId) ?? ensureProfile(openId);
  const after = profile.apBalance;
  const tag = profile.name ? `[${profile.name}] ` : ''; // 有 name 才加前缀，避免出现空的 []
  if (delta === 0) return `\n\n${tag}🍎 AP : ${after}`;
  const before = after - delta;
  const sign = delta >= 0 ? '+' : '';
  return `\n\n${tag}🍎 AP : ${before} → ${after} (${sign}${delta})`;
}

/** Local calendar date as YYYY-MM-DD, used as the per-day check-in key. */
function localDateString(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Daily check-in for a user, keyed by the local calendar date and unique per day.
 * The first check-in of the day awards AP (recorded in the ledger); later attempts on the same day
 * leave the balance unchanged. Ensures the profile exists first. Returns whether this was the first
 * check-in today, the AP awarded, the date key, and the resulting balance.
 */
export function checkIn(openId: string): { firstToday: boolean; awarded: number; date: string; balance: number } {
  const date = localDateString();
  return tx(() => {
    const db = getDb();
    ensureProfileRaw(openId);
    const res = db.prepare(
      'INSERT OR IGNORE INTO checkins(user_open_id, checkin_date, ap_awarded) VALUES (?, ?, ?)'
    ).run(openId, date, DAILY_CHECKIN_AP);
    const firstToday = (res.changes as number) > 0;
    if (firstToday) {
      db.prepare('INSERT INTO ap_ledger(user_open_id, delta, reason) VALUES (?, ?, ?)').run(openId, DAILY_CHECKIN_AP, 'daily_checkin');
      db.prepare('UPDATE profiles SET ap_balance = ap_balance + ? WHERE open_id = ?').run(DAILY_CHECKIN_AP, openId);
    }
    const row = db.prepare('SELECT ap_balance FROM profiles WHERE open_id = ?').get(openId) as { ap_balance: number };
    return { firstToday, awarded: firstToday ? DAILY_CHECKIN_AP : 0, date, balance: row.ap_balance };
  });
}

/**
 * Ensure a profile row exists without an enclosing transaction. A brand-new profile is seeded with
 * the first-contact AP grant (recorded in the ledger) and the first-contact badge; an existing
 * profile keeps its balance and only has its display name refreshed when a non-empty one is given.
 * Returns true when the profile was created by this call.
 */
function ensureProfileRaw(openId: string, name?: string, refMessageId?: string): boolean {
  const db = getDb();
  const isNew = getProfile(openId) === null;
  upsertProfileRaw(openId, name);
  if (isNew) {
    db.prepare(`
      INSERT INTO ap_ledger(user_open_id, delta, reason, ref_message_id)
      VALUES (?, ?, ?, ?)
    `).run(openId, FIRST_CONTACT_AP, 'first_contact', refMessageId ?? null);
    db.prepare('UPDATE profiles SET ap_balance = ap_balance + ? WHERE open_id = ?').run(FIRST_CONTACT_AP, openId);
    db.prepare('INSERT OR IGNORE INTO user_badges(user_open_id, badge_id) VALUES (?, ?)').run(openId, 'first_contact');
  }
  return isNew;
}

/**
 * Ensure a profile exists, initializing a brand-new one with the first-contact grant and badge.
 * Returns the profile, which is never null.
 */
export function ensureProfile(
  openId: string,
  name?: string,
): { openId: string; name: string; apBalance: number; firstSeen: number; lastSeen: number } {
  return tx(() => {
    ensureProfileRaw(openId, name);
    return getProfile(openId)!;
  });
}

/**
 * Record a user interaction: ensure the profile exists (seeding a new one with the first-contact
 * grant and badge) and log the activity. All writes share a single transaction.
 * Returns { isNew:false, apGranted:0 } immediately when openId is falsy.
 */
export function recordInteraction(
  openId: string,
  name: string,
  chatId: string,
  messageId: string,
): { isNew: boolean; apGranted: number } {
  if (!openId) return { isNew: false, apGranted: 0 };
  return tx(() => {
    const isNew = ensureProfileRaw(openId, name, messageId);
    recordActivityRaw('mention', openId, chatId, messageId);
    return { isNew, apGranted: isNew ? FIRST_CONTACT_AP : 0 };
  });
}

// ── error ledger ──────────────────────────────────────────────
// Records every agent/kimi failure for observability + the janitor's threshold alerts.

export interface ErrorRecord {
  corrId?: string | null;
  soul?: string | null;
  chatId?: string | null;
  source?: string | null;
  kind: string;
  summary: string;
  exitCode?: number | null;
  signal?: string | null;
  durationMs?: number | null;
  attempt?: number;
  healed?: boolean;
  postmortem?: string | null;
}

/** Append a failure to the error ledger. Best-effort: never throws into the caller's hot path. */
export function recordError(e: ErrorRecord): void {
  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO errors(corr_id, soul, chat_id, source, kind, summary, exit_code, signal, duration_ms, attempt, healed, postmortem)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      e.corrId ?? null,
      e.soul ?? null,
      e.chatId ?? null,
      e.source ?? null,
      e.kind,
      e.summary,
      e.exitCode ?? null,
      e.signal ?? null,
      e.durationMs ?? null,
      e.attempt ?? 1,
      e.healed ? 1 : 0,
      e.postmortem ?? null,
    );
  } catch {
    /* ledger write must never break a reply */
  }
}

/** Count errors for a chat in the trailing window (used for repeated-failure alerts). */
export function recentErrorCount(chatId: string, sinceMs: number): number {
  try {
    const db = getDb();
    const cutoff = Math.floor((Date.now() - sinceMs) / 1000);
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM errors WHERE chat_id = ? AND created_at >= ?')
      .get(chatId, cutoff) as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

// ── pending replies (restart recovery) ────────────────────────
// A reply being generated is persisted here; deleted when it completes. On worker startup any
// surviving rows are replies interrupted by a restart/crash — recover them (clear reaction, refund
// AP, re-run). All helpers are best-effort: never throw into the reply hot path.

export interface PendingReply {
  id: number;
  agentId: string;
  channel: string;
  chatId: string;
  messageId: string | null;
  sessionKey: string;
  senderOpenId: string | null;
  text: string;
  reactionId: string | null;
  apSpent: number;
  attempts: number;
}

/** Insert a pending-reply row and return its id (0 on failure). */
export function addPendingReply(r: Omit<PendingReply, 'id'>): number {
  try {
    const db = getDb();
    const info = db.prepare(`
      INSERT INTO pending_replies(agent_id, channel, chat_id, message_id, session_key, sender_open_id, text, reaction_id, ap_spent, attempts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      r.agentId, r.channel, r.chatId, r.messageId ?? null, r.sessionKey,
      r.senderOpenId ?? null, r.text, r.reactionId ?? null, r.apSpent ? 1 : 0, r.attempts ?? 0,
    );
    return Number(info.lastInsertRowid) || 0;
  } catch {
    return 0;
  }
}

/** Patch a pending-reply row (reaction id / ap_spent / attempts). */
export function updatePendingReply(
  id: number,
  patch: { reactionId?: string | null; apSpent?: boolean; attempts?: number },
): void {
  if (!id) return;
  try {
    const db = getDb();
    if (patch.reactionId !== undefined) {
      db.prepare('UPDATE pending_replies SET reaction_id = ? WHERE id = ?').run(patch.reactionId ?? null, id);
    }
    if (patch.apSpent !== undefined) {
      db.prepare('UPDATE pending_replies SET ap_spent = ? WHERE id = ?').run(patch.apSpent ? 1 : 0, id);
    }
    if (patch.attempts !== undefined) {
      db.prepare('UPDATE pending_replies SET attempts = ? WHERE id = ?').run(patch.attempts, id);
    }
  } catch {
    /* best-effort */
  }
}

/** Delete a pending-reply row (reply completed). */
export function removePendingReply(id: number): void {
  if (!id) return;
  try {
    getDb().prepare('DELETE FROM pending_replies WHERE id = ?').run(id);
  } catch {
    /* best-effort */
  }
}

/** List pending replies for an agent+channel (interrupted replies, oldest first). */
export function listPendingReplies(agentId: string, channel: string): PendingReply[] {
  try {
    const db = getDb();
    const rows = db.prepare(`
      SELECT id, agent_id, channel, chat_id, message_id, session_key, sender_open_id, text, reaction_id, ap_spent, attempts
      FROM pending_replies WHERE agent_id = ? AND channel = ? ORDER BY id ASC
    `).all(agentId, channel) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      agentId: String(r.agent_id),
      channel: String(r.channel),
      chatId: String(r.chat_id),
      messageId: (r.message_id as string | null) ?? null,
      sessionKey: String(r.session_key ?? ''),
      senderOpenId: (r.sender_open_id as string | null) ?? null,
      text: String(r.text ?? ''),
      reactionId: (r.reaction_id as string | null) ?? null,
      apSpent: Number(r.ap_spent) || 0,
      attempts: Number(r.attempts) || 0,
    }));
  } catch {
    return [];
  }
}

/** Most recent errors (newest first), for `agent doctor`. */
export function recentErrors(limit = 20): Array<{
  created_at: number;
  corr_id: string | null;
  soul: string | null;
  chat_id: string | null;
  kind: string;
  summary: string;
  healed: number;
}> {
  try {
    const db = getDb();
    return db
      .prepare('SELECT created_at, corr_id, soul, chat_id, kind, summary, healed FROM errors ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      created_at: number;
      corr_id: string | null;
      soul: string | null;
      chat_id: string | null;
      kind: string;
      summary: string;
      healed: number;
    }>;
  } catch {
    return [];
  }
}

// ── event system ──────────────────────────────────────────────
// Persist event definitions and every fire (with send status + message_id). These are NOT
// best-effort-silent: the event engine wants to know if recording failed, so they throw.

/** Upsert an event-type definition row (mirrors the in-code config so dispatches can reference it). */
export function upsertEventType(t: {
  eventTypeId: string;
  title?: string;
  description?: string;
  scope?: string;
  targetChatId?: string | null;
  baseImage?: string | null;
  renderConfig?: string | null;
  enabled?: boolean;
}): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO event_types(event_type_id, title, description, scope, target_chat_id, base_image, render_config, enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
    ON CONFLICT(event_type_id) DO UPDATE SET
      title=excluded.title, description=excluded.description, scope=excluded.scope,
      target_chat_id=excluded.target_chat_id, base_image=excluded.base_image,
      render_config=excluded.render_config, enabled=excluded.enabled, updated_at=unixepoch()
  `).run(
    t.eventTypeId, t.title ?? '', t.description ?? '', t.scope ?? 'global',
    t.targetChatId ?? null, t.baseImage ?? null, t.renderConfig ?? null, t.enabled === false ? 0 : 1,
  );
}

export interface EventDispatchInput {
  eventTypeId: string;
  triggerReason?: string;
  scope?: string;
  actorOpenId?: string | null;
  target?: string | null;
  renderedImage?: string | null;
  payload?: object | null;
}

/** Insert a dispatch row in 'pending' state; returns its id. */
export function insertEventDispatch(d: EventDispatchInput): number {
  const db = getDb();
  const info = db.prepare(`
    INSERT INTO event_dispatches(event_type_id, trigger_reason, scope, actor_open_id, target, rendered_image, payload, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
  `).run(
    d.eventTypeId, d.triggerReason ?? '', d.scope ?? 'global', d.actorOpenId ?? null,
    d.target ?? null, d.renderedImage ?? null, d.payload != null ? JSON.stringify(d.payload) : null,
  );
  return Number(info.lastInsertRowid) || 0;
}

/** Mark a dispatch row sent/failed and store the resulting message_id (or error). */
export function updateEventDispatch(
  id: number,
  patch: { status?: 'pending' | 'sent' | 'failed'; messageId?: string | null; errorMsg?: string | null; sentAt?: number },
): void {
  if (!id) return;
  const db = getDb();
  if (patch.status !== undefined) db.prepare('UPDATE event_dispatches SET status = ? WHERE id = ?').run(patch.status, id);
  if (patch.messageId !== undefined) db.prepare('UPDATE event_dispatches SET message_id = ? WHERE id = ?').run(patch.messageId ?? null, id);
  if (patch.errorMsg !== undefined) db.prepare('UPDATE event_dispatches SET error_msg = ? WHERE id = ?').run(patch.errorMsg ?? null, id);
  if (patch.sentAt !== undefined) db.prepare('UPDATE event_dispatches SET sent_at = ? WHERE id = ?').run(patch.sentAt, id);
}

/** Whether an event was already successfully dispatched to a given actor (fire-once guard). */
export function hasSuccessfulDispatch(eventTypeId: string, actorOpenId: string): boolean {
  try {
    const row = getDb()
      .prepare("SELECT 1 FROM event_dispatches WHERE event_type_id = ? AND actor_open_id = ? AND status = 'sent' LIMIT 1")
      .get(eventTypeId, actorOpenId);
    return !!row;
  } catch {
    return false;
  }
}

/** Look up a dispatch by the feishu message_id (for the future reaction-tally sync). */
export function getEventDispatchByMessageId(messageId: string): { id: number; eventTypeId: string } | null {
  try {
    const row = getDb()
      .prepare('SELECT id, event_type_id FROM event_dispatches WHERE message_id = ?')
      .get(messageId) as { id: number; event_type_id: string } | undefined;
    return row ? { id: row.id, eventTypeId: row.event_type_id } : null;
  } catch {
    return null;
  }
}

/**
 * Whether a user has a first-contact record — i.e. has ever interacted with the agent (which seeds
 * the profile + the 'first_contact' badge in {@link ensureProfile}). Used to gate event rewards on
 * "曾经 @ 过 SeeAlpha". Returns false for members we only ever saw lurking in group captures.
 */
export function hasFirstContact(openId: string): boolean {
  if (!openId) return false;
  try {
    const row = getDb()
      .prepare("SELECT 1 FROM user_badges WHERE user_open_id = ? AND badge_id = 'first_contact' LIMIT 1")
      .get(openId);
    return !!row;
  } catch {
    return false;
  }
}

export interface SilentMember {
  openId: string;
  /** display name (latest non-empty captured sender_name, else profile name, else '') */
  name: string;
  /** last message time in ms (messages.create_time unit) */
  lastSpoke: number;
  /** chat_id of their most recent message — a roster to look their name up in when it's missing */
  chatId: string;
}

/** A monitored chat that contributes members to the directory (for "which groups did we search"). */
export interface DirectoryChat {
  chatId: string;
  name: string;
  /** number of members currently present in this chat */
  present: number;
}

export interface SilentMemberReport {
  /** the whole candidate pool: every member currently present in a monitored chat, minus excludes */
  members: SilentMember[];
  /** subset whose last message predates the cutoff — INCLUDING people who have never spoken (lastSpoke=0) */
  silent: SilentMember[];
  /** the monitored chats that contributed members (the search scope) */
  chats: DirectoryChat[];
  /** the cutoff used, in ms (now - silent window) */
  cutoffMs: number;
}

/**
 * Survey community members for the "lurker" selection. The candidate pool is the member directory
 * restricted to the event's SOURCE group(s) — `sourceChatIds` (when omitted, all monitored chats) —
 * i.e. everyone currently present in those groups (internal AND external), whether or not they ever
 * spoke, minus `excludeOpenIds`. Each member's last-spoke time is joined from messages
 * (0 = never spoke). The "silent" subset is everyone whose last message predates `cutoffMs`, which by
 * definition INCLUDES never-spoke members (the ultimate lurkers). Sorted oldest-spoke first so a
 * caller can pick the quietest as a forced-fire fallback. `chats` lists the source groups searched.
 *
 * Source ≠ target: the event is announced to its configured target regardless of these groups.
 * `cutoffMs` is in MILLISECONDS (matches messages.create_time via larkTimeToMs).
 */
export function silentMemberReport(
  cutoffMs: number,
  opts: { sourceChatIds?: string[]; excludeOpenIds?: string[] } = {},
): SilentMemberReport {
  try {
    const db = getDb();
    const excludes = (opts.excludeOpenIds ?? []).filter(Boolean);
    const sources = (opts.sourceChatIds ?? []).filter(Boolean);
    const notIn = excludes.length ? `AND cm.open_id NOT IN (${excludes.map(() => '?').join(',')})` : '';
    // Source-group restriction: only members present in the event's source group(s).
    const srcIn = sources.length ? `AND cm.chat_id IN (${sources.map(() => '?').join(',')})` : '';
    // One row per distinct present member (in the source groups), with their latest message time
    // (0 = never), name from the directory, and a representative chat. Never/oldest-spoke first.
    const rows = db.prepare(`
      SELECT
        cm.open_id AS open_id,
        (SELECT cmn.name FROM chat_members cmn
         WHERE cmn.open_id = cm.open_id AND cmn.name <> ''
         ORDER BY cmn.last_seen DESC LIMIT 1) AS name,
        COALESCE((SELECT MAX(m.create_time) FROM messages m WHERE m.sender_open_id = cm.open_id), 0) AS last_spoke,
        MIN(cm.chat_id) AS chat_id
      FROM chat_members cm
      WHERE cm.present = 1
        ${notIn}
        ${srcIn}
      GROUP BY cm.open_id
      ORDER BY last_spoke ASC
    `).all(...excludes, ...sources) as Array<{ open_id: string; name: string | null; last_spoke: number; chat_id: string }>;
    const members: SilentMember[] = rows.map((r) => ({
      openId: r.open_id,
      name: r.name ?? '',
      lastSpoke: r.last_spoke ?? 0,
      chatId: r.chat_id ?? '',
    }));
    const silent = members.filter((m) => m.lastSpoke < cutoffMs); // lastSpoke=0 (never) is < cutoff too
    const chatRows = db.prepare(`
      SELECT cm.chat_id AS chat_id,
             COALESCE((SELECT c.name FROM chats c WHERE c.chat_id = cm.chat_id), '') AS name,
             COUNT(*) AS present
      FROM chat_members cm
      WHERE cm.present = 1
        ${srcIn}
      GROUP BY cm.chat_id
      ORDER BY present DESC
    `).all(...sources) as Array<{ chat_id: string; name: string; present: number }>;
    const chats: DirectoryChat[] = chatRows.map((r) => ({ chatId: r.chat_id, name: r.name, present: r.present }));
    return { members, silent, chats, cutoffMs };
  } catch {
    return { members: [], silent: [], chats: [], cutoffMs };
  }
}

// ── chat member directory ─────────────────────────────────────
// The roster of every person in a monitored chat (internal + external), synced periodically. Distinct
// from profiles (gamification) on purpose; see the SCHEMA_V9 comment. Append-only: leavers are kept.

/** A member identified by open_id with a display name, for roster-change detail. */
export interface MemberRef {
  openId: string;
  name: string;
}

/** Result of reconciling one chat's roster: delta counts plus the per-person change lists. */
export interface SyncChatMembersResult {
  /** number of members new to this chat's directory this round */
  added: number;
  /** size of the current roster (people present now) */
  total: number;
  /** number of members previously present but absent now */
  left: number;
  /** number of members whose display name changed */
  renamed: number;
  joinedMembers: MemberRef[];
  leftMembers: MemberRef[];
  renamedMembers: MemberRef[];
}

/**
 * Reconcile a chat's roster against the directory. Roster members are upserted as present=1 with
 * their current name (so a rename is picked up); members previously present but absent now are
 * flagged present=0 but KEPT (they may return). Nothing is ever deleted. Any EXISTING profile (an
 * actual interactor) also has its display name refreshed — but no profile is created here, to keep
 * non-participants out of the gamification table. Returns added / left / renamed counts.
 */
export function syncChatMembers(
  chatId: string,
  members: Map<string, string>,
): SyncChatMembersResult {
  return tx(() => {
    const db = getDb();
    const prior = db.prepare('SELECT open_id, name, present FROM chat_members WHERE chat_id = ?').all(chatId) as Array<{ open_id: string; name: string; present: number }>;
    const oldName = new Map(prior.map((r) => [r.open_id, r.name]));
    const wasPresent = new Set(prior.filter((r) => r.present === 1).map((r) => r.open_id));
    // Flag everyone absent first; the upsert flips present back for the current roster. Rows survive.
    db.prepare('UPDATE chat_members SET present = 0 WHERE chat_id = ?').run(chatId);
    const up = db.prepare(`
      INSERT INTO chat_members(chat_id, open_id, name, present, last_seen)
      VALUES (?, ?, ?, 1, unixepoch())
      ON CONFLICT(chat_id, open_id) DO UPDATE SET
        name      = CASE WHEN excluded.name <> '' THEN excluded.name ELSE chat_members.name END,
        present   = 1,
        last_seen = unixepoch()
    `);
    // Keep an existing interactor's profile name fresh on rename. UPDATE-only (no INSERT) so we never
    // add a non-participant to profiles (the daily AP floor reset would otherwise grant them AP).
    const freshenProfile = db.prepare('UPDATE profiles SET name = ? WHERE open_id = ? AND name <> ?');
    // Collect the (open_id, name) of each joiner/renamer so the periodic round can be persisted with
    // its full detail. A joiner's name is the current one; a renamer's name is the NEW one.
    const joinedMembers: MemberRef[] = [];
    const renamedMembers: MemberRef[] = [];
    for (const [openId, name] of members) {
      up.run(chatId, openId, name ?? '');
      if (!oldName.has(openId)) {
        joinedMembers.push({ openId, name: name ?? '' });
      } else if (name && oldName.get(openId) && oldName.get(openId) !== name) {
        renamedMembers.push({ openId, name });
      }
      if (name) freshenProfile.run(name, openId, name);
    }
    // A leaver was present before but is absent from the current roster; record their last-known name.
    const leftMembers: MemberRef[] = [];
    for (const openId of wasPresent) {
      if (!members.has(openId)) leftMembers.push({ openId, name: oldName.get(openId) ?? '' });
    }
    return {
      added: joinedMembers.length,
      total: members.size,
      left: leftMembers.length,
      renamed: renamedMembers.length,
      joinedMembers,
      leftMembers,
      renamedMembers,
    };
  });
}

/** Why a chat is inactive: 'dissolved' (232009, permanent) or 'inaccessible' (kicked/no-perm, recoverable). */
export type ChatInactiveReason = 'dissolved' | 'inaccessible';

/**
 * Mark a chat INACTIVE (stop servicing it): stamp chats.dissolved_at + inactive_reason and mark its
 * whole roster absent (present=0; rows are kept). Idempotent — keeps the first reason/timestamp on
 * repeat calls. Best-effort. Returns the number of members flipped from present to absent.
 */
export function markChatInactive(chatId: string, reason: ChatInactiveReason): number {
  if (!chatId) return 0;
  try {
    return tx(() => {
      const db = getDb();
      // Ensure the chat row exists so the flag sticks even for a chat we only ever polled.
      db.prepare('INSERT OR IGNORE INTO chats(chat_id) VALUES (?)').run(chatId);
      db.prepare(
        'UPDATE chats SET dissolved_at = unixepoch(), inactive_reason = ? WHERE chat_id = ? AND dissolved_at IS NULL'
      ).run(reason, chatId);
      const info = db.prepare('UPDATE chat_members SET present = 0 WHERE chat_id = ? AND present = 1').run(chatId);
      return Number(info.changes) || 0;
    });
  } catch {
    return 0;
  }
}

/** Clear a chat's inactive flag (e.g. an 'inaccessible' chat we were re-added to). Best-effort. */
export function clearChatInactive(chatId: string): void {
  if (!chatId) return;
  try {
    getDb().prepare('UPDATE chats SET dissolved_at = NULL, inactive_reason = NULL WHERE chat_id = ?').run(chatId);
  } catch {
    /* best-effort */
  }
}

/** Inactive chats (for ops visibility, e.g. `agent doctor`), most recently marked first. */
export function listInactiveChats(): Array<{ chatId: string; name: string; inactiveAt: number; reason: string }> {
  try {
    const rows = getDb().prepare(
      'SELECT chat_id, name, dissolved_at, inactive_reason FROM chats WHERE dissolved_at IS NOT NULL ORDER BY dissolved_at DESC'
    ).all() as Array<{ chat_id: string; name: string; dissolved_at: number; inactive_reason: string | null }>;
    return rows.map((r) => ({
      chatId: r.chat_id,
      name: r.name ?? '',
      inactiveAt: r.dissolved_at,
      reason: r.inactive_reason ?? 'dissolved',
    }));
  } catch {
    return [];
  }
}

/** Whether a chat is flagged inactive (so callers skip polling / syncing it). */
export function isChatInactive(chatId: string): boolean {
  return chatInactiveReason(chatId) !== null;
}

/** A chat's inactive reason, or null when it's active. */
export function chatInactiveReason(chatId: string): ChatInactiveReason | null {
  if (!chatId) return null;
  try {
    const row = getDb()
      .prepare('SELECT inactive_reason FROM chats WHERE chat_id = ? AND dissolved_at IS NOT NULL')
      .get(chatId) as { inactive_reason: string | null } | undefined;
    if (!row) return null;
    return row.inactive_reason === 'inaccessible' ? 'inaccessible' : 'dissolved';
  } catch {
    return null;
  }
}

/** Best-effort: record/refresh a single member's name in a chat's roster (live-resolved lookups). */
export function recordChatMember(chatId: string, openId: string, name: string): void {
  if (!chatId || !openId || !name) return;
  try {
    getDb().prepare(`
      INSERT INTO chat_members(chat_id, open_id, name, present, last_seen)
      VALUES (?, ?, ?, 1, unixepoch())
      ON CONFLICT(chat_id, open_id) DO UPDATE SET
        name = excluded.name, last_seen = unixepoch()
    `).run(chatId, openId, name);
  } catch {
    /* best-effort */
  }
}

/** Look up a member's display name from the directory (any chat), most-recently-seen first; '' if unknown. */
export function memberName(openId: string): string {
  if (!openId) return '';
  try {
    const row = getDb()
      .prepare("SELECT name FROM chat_members WHERE open_id = ? AND name <> '' ORDER BY last_seen DESC LIMIT 1")
      .get(openId) as { name: string } | undefined;
    return row?.name ?? '';
  } catch {
    return '';
  }
}

/**
 * Directory head-counts (deduped distinct open_ids):
 *   distinct        — everyone EVER seen (incl. leavers) = 名册累计
 *   present         — distinct present right now across all chats = 当前在群去重人数
 *   presentInternal — distinct present in internal chats (chats.external 0/null)
 *   presentExternal — distinct present in external chats (chats.external = 1)
 * internal + external can exceed present (someone in both kinds is counted once in each).
 */
export function directoryStats(): { distinct: number; present: number; presentInternal: number; presentExternal: number } {
  try {
    const db = getDb();
    const distinct = (db.prepare('SELECT COUNT(DISTINCT open_id) AS n FROM chat_members').get() as { n: number }).n;
    const present = (db.prepare('SELECT COUNT(DISTINCT open_id) AS n FROM chat_members WHERE present = 1').get() as { n: number }).n;
    const presentInternal = (db.prepare(`
      SELECT COUNT(DISTINCT cm.open_id) AS n FROM chat_members cm
      LEFT JOIN chats c ON c.chat_id = cm.chat_id
      WHERE cm.present = 1 AND COALESCE(c.external, 0) = 0
    `).get() as { n: number }).n;
    const presentExternal = (db.prepare(`
      SELECT COUNT(DISTINCT cm.open_id) AS n FROM chat_members cm
      LEFT JOIN chats c ON c.chat_id = cm.chat_id
      WHERE cm.present = 1 AND COALESCE(c.external, 0) = 1
    `).get() as { n: number }).n;
    return { distinct, present, presentInternal, presentExternal };
  } catch {
    return { distinct: 0, present: 0, presentInternal: 0, presentExternal: 0 };
  }
}

// ── member sync round time-series (ops analytics) ─────────────
// One row per periodic (≈5-min) roster sync, aggregated across all monitored chats. See SCHEMA_V10.

/**
 * Render a list of members as the ops-detail string "(open_id, name),(open_id, name)". Whitespace in
 * a name is collapsed to single spaces (so the line stays single-field-safe); empty list → "".
 */
export function formatMemberRefs(refs: MemberRef[]): string {
  return refs
    .map((r) => `(${r.openId}, ${String(r.name ?? '').replace(/\s+/g, ' ').trim()})`)
    .join(',');
}

export interface MemberSyncRoundInput {
  /** when the round completed, in unix SECONDS */
  syncedAt: number;
  /** number of chats covered this round */
  chatCount: number;
  /** 在群合计: sum of each chat's present count (a member in N chats counts N times) */
  presentTotal: number;
  /** 当前在群去重人数: distinct present across all chats (live = directoryStats().present) */
  presentDistinct?: number;
  /** 内部群去重在群人数 */
  presentInternal?: number;
  /** 外部群去重在群人数 */
  presentExternal?: number;
  /** 本轮新增 */
  joinedCount: number;
  /** 本轮离开 */
  leftCount: number;
  /** 本轮改名 */
  renamedCount: number;
  /** 名册累计: distinct open_ids ever seen */
  rosterTotal: number;
  /** "(ou, name),…" detail (live rounds); backfilled rounds leave these empty */
  joinedDetail?: string;
  leftDetail?: string;
  renamedDetail?: string;
  /** 'live' (recorded as it happened) | 'backfill' (reconstructed from logs) */
  source?: 'live' | 'backfill';
}

/**
 * Record one member-sync round into the ops time-series. synced_at is UNIQUE, so a round already
 * recorded for that instant is left untouched (idempotent: backfill never double-counts). Returns
 * true when a new row was inserted. Best-effort: never throws into the sync loop.
 */
export function recordMemberSyncRound(r: MemberSyncRoundInput): boolean {
  try {
    const info = getDb().prepare(`
      INSERT OR IGNORE INTO member_sync_rounds(
        synced_at, chat_count, present_total, present_distinct, present_internal, present_external,
        joined_count, left_count, renamed_count,
        roster_total, joined_detail, left_detail, renamed_detail, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Math.trunc(r.syncedAt),
      r.chatCount,
      r.presentTotal,
      r.presentDistinct ?? 0,
      r.presentInternal ?? 0,
      r.presentExternal ?? 0,
      r.joinedCount,
      r.leftCount,
      r.renamedCount,
      r.rosterTotal,
      r.joinedDetail ?? '',
      r.leftDetail ?? '',
      r.renamedDetail ?? '',
      r.source ?? 'live',
    );
    return (info.changes as number) > 0;
  } catch {
    return false;
  }
}

/** Earliest recorded round time (unix seconds) for a given source, or null if none. */
export function earliestMemberRoundAt(source?: 'live' | 'backfill'): number | null {
  try {
    const db = getDb();
    const row = source
      ? db.prepare('SELECT MIN(synced_at) AS t FROM member_sync_rounds WHERE source = ?').get(source) as { t: number | null }
      : db.prepare('SELECT MIN(synced_at) AS t FROM member_sync_rounds').get() as { t: number | null };
    return row?.t ?? null;
  } catch {
    return null;
  }
}

export interface MemberSyncRoundRow {
  id: number;
  syncedAt: number;
  chatCount: number;
  presentTotal: number;
  presentDistinct: number;
  presentInternal: number;
  presentExternal: number;
  joinedCount: number;
  leftCount: number;
  renamedCount: number;
  rosterTotal: number;
  joinedDetail: string;
  leftDetail: string;
  renamedDetail: string;
  source: string;
}

/** Most recent member-sync rounds (newest first), for inspection / export. */
export function recentMemberSyncRounds(limit = 50): MemberSyncRoundRow[] {
  try {
    const rows = getDb().prepare(`
      SELECT id, synced_at, chat_count, present_total, present_distinct, present_internal, present_external,
             joined_count, left_count, renamed_count,
             roster_total, joined_detail, left_detail, renamed_detail, source
      FROM member_sync_rounds ORDER BY synced_at DESC LIMIT ?
    `).all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      syncedAt: Number(r.synced_at),
      chatCount: Number(r.chat_count),
      presentTotal: Number(r.present_total),
      presentDistinct: Number(r.present_distinct),
      presentInternal: Number(r.present_internal),
      presentExternal: Number(r.present_external),
      joinedCount: Number(r.joined_count),
      leftCount: Number(r.left_count),
      renamedCount: Number(r.renamed_count),
      rosterTotal: Number(r.roster_total),
      joinedDetail: String(r.joined_detail ?? ''),
      leftDetail: String(r.left_detail ?? ''),
      renamedDetail: String(r.renamed_detail ?? ''),
      source: String(r.source ?? ''),
    }));
  } catch {
    return [];
  }
}

/** Delete all backfilled rounds (source='backfill'); live rounds are kept. Returns rows removed. */
export function deleteBackfillRounds(): number {
  try {
    const info = getDb().prepare("DELETE FROM member_sync_rounds WHERE source = 'backfill'").run();
    return Number(info.changes) || 0;
  } catch {
    return 0;
  }
}

// ── event schedule state (timed+random triggers) ──────────────
// One row per scheduled event. The day-planner sets last_eval_at + next_fire_at when it picks a
// within-window time for the new logical day (consuming the everyDays cadence); the roll at that time
// records last_fire_at/last_outcome and clears next_fire_at. Persisting next_fire_at lets a restart
// re-arm the same instant rather than re-randomise or double-fire.

export interface ScheduleState {
  /** when the event was last planned for a logical day (consumes the everyDays cadence) */
  lastEvalAt: number | null;
  /** when it last actually fired */
  lastFireAt: number | null;
  /** outcome of the last roll: 'fired' | 'missed' | 'skipped' | 'send-failed' */
  lastOutcome: string | null;
  /** a planned-but-not-yet-rolled within-window fire time (unix seconds), or null */
  nextFireAt: number | null;
}

/** Read an event's schedule state (all-null shape when there's no row yet). */
export function getScheduleState(eventTypeId: string): ScheduleState {
  try {
    const row = getDb()
      .prepare('SELECT last_eval_at, last_fire_at, last_outcome, next_fire_at FROM event_schedule_state WHERE event_type_id = ?')
      .get(eventTypeId) as
      | { last_eval_at: number | null; last_fire_at: number | null; last_outcome: string | null; next_fire_at: number | null }
      | undefined;
    return {
      lastEvalAt: row?.last_eval_at ?? null,
      lastFireAt: row?.last_fire_at ?? null,
      lastOutcome: row?.last_outcome ?? null,
      nextFireAt: row?.next_fire_at ?? null,
    };
  } catch {
    return { lastEvalAt: null, lastFireAt: null, lastOutcome: null, nextFireAt: null };
  }
}

/**
 * Plan a within-window fire for an event: record the chosen fire time (`fireAtUnix`) and stamp
 * `evalAtUnix` as the cadence anchor (so it won't be re-planned until everyDays later).
 */
export function planScheduleFire(eventTypeId: string, fireAtUnix: number, evalAtUnix: number): void {
  try {
    getDb().prepare(`
      INSERT INTO event_schedule_state(event_type_id, last_eval_at, next_fire_at)
      VALUES (?, ?, ?)
      ON CONFLICT(event_type_id) DO UPDATE SET
        last_eval_at = excluded.last_eval_at,
        next_fire_at = excluded.next_fire_at
    `).run(eventTypeId, evalAtUnix, fireAtUnix);
  } catch {
    /* best-effort */
  }
}

/** Resolve a planned roll: record the outcome, stamp last_fire_at when it actually fired, clear next_fire_at. */
export function resolveScheduleRoll(
  eventTypeId: string,
  outcome: 'fired' | 'missed' | 'skipped' | 'send-failed',
): void {
  try {
    const now = Math.floor(Date.now() / 1000);
    getDb().prepare(`
      UPDATE event_schedule_state
      SET last_outcome = ?,
          last_fire_at = CASE WHEN ? = 'fired' THEN ? ELSE last_fire_at END,
          next_fire_at = NULL
      WHERE event_type_id = ?
    `).run(outcome, outcome, now, eventTypeId);
  } catch {
    /* best-effort */
  }
}
