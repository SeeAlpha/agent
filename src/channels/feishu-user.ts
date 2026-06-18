import type { Agent } from '../core/agent.js';
import type { Channel } from './channel.js';
import type { ResolvedAgent } from '../core/configs.js';
import {
  listMessages,
  sendText,
  replyText,
  addReaction,
  removeReaction,
  isLoggedIn,
  listChatMembers,
  LarkApiError,
  isChatGoneError,
  isChatInaccessibleError,
  type LarkMessage,
} from '../core/lark.js';
import { loadCursor, saveCursor } from '../core/state.js';
import { append as appendTranscript, upsertChat } from '../core/transcript.js';
import { log, preview } from '../core/log.js';
import { dispatchCommand } from '../core/commands.js';
import * as store from '../core/store.js';

// After a restart, only respond to messages sent after the startup time; allow some slack for clock skew. Capture (transcript) is not subject to this limit.
const STARTUP_GRACE_MS = 5000;

// ── Feishu user identity channel (acting as you) ────────────────────────────────
// Uses the personal account to poll "each internal chat" (can see all messages in the chat), and for each fresh message:
//   ① when capture is on, first record it into transcript (regardless of trigger, as a knowledge-base prerequisite)
//   ② self-identification: skip if sender open_id === selfOpenId (to avoid self-triggering)
//   ③ trigger check: mention / prefix / all → only call the agent when triggered, and the reply is shown as yourself
// Each internal chat runs its own polling loop, with cursor key feishu-user-<profile>-<chatId>.

function isAgentMessage(content: string): boolean {
  return content.startsWith('🤖');
}

export class FeishuUserChannel implements Channel {
  readonly name = 'feishu-user';
  private cfg: ResolvedAgent;
  private startedAtMs = 0;

  constructor(cfg: ResolvedAgent) {
    this.cfg = cfg;
  }

  run(agent: Agent): Promise<void> {
    const cfg = this.cfg;
    const profile = cfg.larkProfile;
    this.startedAtMs = Date.now();
    // 静默模式（serve --quiet → AGENT_QUIET）：照常采集对话、记录互动、同步群成员，但绝不回复任何
    // 飞书 p2p/群/@，也不调用 LLM（不耗 kimi、不扣 AP、不加表情）。CLI 频道是独立进程，不受影响。
    const quiet = process.env.AGENT_QUIET === '1';

    if (!isLoggedIn(profile)) {
      throw new Error(
        `lark-cli 尚未登录（profile=${profile}）：请先 lark-cli --profile ${profile} auth login --domain im`
      );
    }
    if (cfg.chats.length === 0) {
      log.warn(`${agent.name}：没有要监听的内部群（listen 解析为空），频道闲置。`);
    }

    log.info(
      `${agent.name} 已上线（飞书 user 频道，profile=${profile}${quiet ? '，quiet 静默模式：只采集不回复' : ''}）。` +
        `启动监听 ${cfg.chats.length} 个群（${cfg.listenAll ? '全部群' : '内部群'}），每 ${cfg.pollIntervalMs}ms 轮询，` +
        `每 ${Math.round(cfg.discoveryRefreshMs / 60_000)} 分钟重扫一次群清单。`
    );
    log.info(`   触发模式：${cfg.trigger}；采集：${cfg.capture ? '开' : '关'}`);

    let running = true;
    const stop = (): void => {
      running = false;
      log.info('收到结束信号，已保存进度，退出。');
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop); // the supervisor sends SIGTERM on hot restart

    // Chats whose listening loop has already started (deduplicated by chatId), to avoid starting duplicate loops on rescan.
    const started = new Set<string>();
    const startNew = (chats: { chatId: string; name: string; external: boolean }[]): number => {
      let added = 0;
      for (const chat of chats) {
        if (!chat.chatId || started.has(chat.chatId)) continue;
        const reason = store.chatInactiveReason(chat.chatId);
        // A dissolved chat (232009) is permanently gone — never re-listen. Mark it started so repeated
        // rescans don't keep logging the skip.
        if (reason === 'dissolved') {
          started.add(chat.chatId);
          log.info(`群【${chat.name || chat.chatId}】已解散，跳过监听。`);
          continue;
        }
        // An 'inaccessible' chat that shows up here again is in our live discovery list → we can reach
        // it once more (re-added). Clear the flag and resume monitoring it.
        if (reason === 'inaccessible') {
          store.clearChatInactive(chat.chatId);
          log.info(`群【${chat.name || chat.chatId}】恢复可访问，重新开始监听。`);
        }
        started.add(chat.chatId);
        added += 1;
        this.startChatLoop(agent, chat.chatId, chat.name, chat.external, () => running);
      }
      return added;
    };

    startNew(cfg.chats);

    // Sync the full member roster of every monitored chat into the directory (chat_members): captures
    // everyone (internal AND external), even people who never spoke; new joiners are imported, leavers
    // are kept (present=0) in case they return. Best-effort per chat. Each listChatMembers is a
    // blocking lark-cli call, so this briefly delays polling — acceptable on the discovery cadence.
    const syncMembers = (chats: { chatId: string; name: string }[]): void => {
      let added = 0;
      let present = 0;
      let left = 0;
      let renamed = 0;
      // Aggregate the per-person change detail across all chats, so this round can be persisted with
      // the (open_id, name) of everyone who joined / left / got renamed (see member_sync_rounds).
      const joined: store.MemberRef[] = [];
      const leftMembers: store.MemberRef[] = [];
      const renamedMembers: store.MemberRef[] = [];
      for (const chat of chats) {
        if (!chat.chatId) continue;
        if (store.isChatInactive(chat.chatId)) continue; // known gone/inaccessible → skip silently
        try {
          const roster = listChatMembers(chat.chatId, { profile });
          // We're always a member of a chat we monitor, so a truly empty roster means the fetch failed
          // transiently (and was swallowed). Skip rather than let syncChatMembers mark EVERYONE left —
          // which would corrupt the present count and the member_sync_rounds analytics. Retries next round.
          if (roster.size === 0) {
            log.warn(`群成员同步【${chat.name || chat.chatId}】：本轮取到空名册（疑似临时失败），跳过本轮以免误判全员离开。`);
            continue;
          }
          const r = store.syncChatMembers(chat.chatId, roster);
          added += r.added;
          present += r.total;
          left += r.left;
          renamed += r.renamed;
          joined.push(...r.joinedMembers);
          leftMembers.push(...r.leftMembers);
          renamedMembers.push(...r.renamedMembers);
          if (r.added > 0 || r.left > 0 || r.renamed > 0) {
            log.info(`群成员同步【${chat.name || chat.chatId}】：在群 ${r.total} 人，新增 ${r.added}，离开 ${r.left}（已保留），改名 ${r.renamed}`);
          }
        } catch (e) {
          // A dissolved group (232009) is permanently gone: flag it (members→离开), stop syncing it,
          // and don't treat it as a sync failure worth a warning every 5 minutes.
          if (isChatGoneError(e)) {
            const n = store.markChatInactive(chat.chatId, 'dissolved');
            log.warn(`群成员同步：群【${chat.name || chat.chatId}】已解散（code 232009），已标记 ${n} 名成员离开，今后不再同步该群。`);
            continue;
          }
          // Inaccessible (kicked / no permission): the per-chat poll loop owns the conservative
          // stand-down (after N consecutive). Here just note it once and move on, no per-chat hammering.
          if (isChatInaccessibleError(e)) {
            log.warn(`群成员同步：群【${chat.name || chat.chatId}】暂时无法访问（疑似被移出/无权限），交由轮询循环判定是否停轮。`);
            continue;
          }
          log.warn(`群成员同步失败【${chat.name || chat.chatId}】：`, (e as Error).message);
        }
      }
      const dir = store.directoryStats();
      // Persist this round to the ops time-series (every round, even no-change ones, so the series is
      // continuous). Best-effort: a failed write never disrupts the sync loop.
      store.recordMemberSyncRound({
        syncedAt: Math.floor(Date.now() / 1000),
        chatCount: chats.length,
        presentTotal: present,
        presentDistinct: dir.present,
        presentInternal: dir.presentInternal,
        presentExternal: dir.presentExternal,
        joinedCount: added,
        leftCount: left,
        renamedCount: renamed,
        rosterTotal: dir.distinct,
        joinedDetail: store.formatMemberRefs(joined),
        leftDetail: store.formatMemberRefs(leftMembers),
        renamedDetail: store.formatMemberRefs(renamedMembers),
        source: 'live',
      });
      // Only worth an INFO line when something actually changed; otherwise keep it at DEBUG so the
      // routine "nothing changed" sync (every few minutes) doesn't spam the log.
      const summary = `群成员同步完成：${chats.length} 群、在群合计 ${present} 人、本轮新增 ${added} 人、离开 ${left} 人、改名 ${renamed} 人；名册累计 ${dir.distinct} 人`;
      if (added > 0 || left > 0 || renamed > 0) log.info(summary);
      else log.debug(summary);
    };
    // Initial sync runs slightly after startup so the poll loops come online first.
    setTimeout(() => { if (running) syncMembers(cfg.chats); }, 3000);

    // Periodically rescan the chat list (pick up newly joined chats) AND refresh every chat's member
    // roster, on the discovery cadence (discoveryRefreshMs).
    const rescan = (): void => {
      if (!running) return;
      try {
        const chats = cfg.rediscover();
        const added = startNew(chats);
        if (added > 0) log.info(`重扫群清单：新增监听 ${added} 个群（共 ${started.size}）`);
        syncMembers(chats);
      } catch (e) {
        log.warn('重扫群清单失败：', (e as Error).message);
      }
      if (running) setTimeout(rescan, cfg.discoveryRefreshMs);
    };
    setTimeout(rescan, cfg.discoveryRefreshMs);

    return new Promise(() => {
      /* stays resident until SIGINT */
    });
  }

  /** Start an independent polling loop for a single chat (each with its own cursor). */
  private startChatLoop(
    agent: Agent,
    chatId: string,
    chatName: string,
    external: boolean,
    isRunning: () => boolean
  ): void {
    const cfg = this.cfg;
    const profile = cfg.larkProfile;
    // 静默模式（serve --quiet → AGENT_QUIET）：照常采集/记录，但 handle() 不回复、不调用 LLM、不加表情。
    const quiet = process.env.AGENT_QUIET === '1';
    // Register this chat in the database so messages can reference it via foreign key.
    try { upsertChat({ chatId, name: chatName, external }); } catch { /* best-effort */ }
    const key = `feishu-user-${profile}-${chatId}`;
    const cursor = loadCursor(key);

    if (cursor.lastPosition === null) {
      try {
        const latest = listMessages(chatId, { pageSize: 1, sort: 'desc', profile });
        cursor.lastPosition = latest.length ? latest[0].position : -1;
        cursor.lastMessageId = latest.length ? latest[0].messageId : null;
        saveCursor(key, cursor);
        log.info(`[${chatName || chatId}] 首次启动，从 position ${cursor.lastPosition} 之后监听`);
      } catch (e) {
        // A chat that's already dissolved at startup: mark it and don't start a poll loop for it
        // (otherwise the first tick would just stand it down anyway, after a scary init error).
        if (isChatGoneError(e)) {
          const n = store.markChatInactive(chatId, 'dissolved');
          log.warn(`[${chatName || chatId}] 群已解散（code 232009），不启动轮询；已标记 ${n} 名成员离开。`);
          return;
        }
        log.error(`[${chatName || chatId}] 初始化游标失败：`, (e as Error).message);
      }
    } else {
      log.info(`[${chatName || chatId}] 接续进度，从 position ${cursor.lastPosition} 之后监听`);
    }

    const buildContext = (descMessages: LarkMessage[], upto: number): string =>
      descMessages
        .filter((m) => m.position <= upto && m.msgType === 'text')
        .slice(0, cfg.contextSize)
        .reverse()
        .map((m) => {
          const agentMsg = isAgentMessage(m.content);
          const who = agentMsg ? agent.name : '使用者';
          const text = agentMsg
            ? m.content.replace(/^🤖\s*[^:：]*[:：]\s*/, '')
            : m.content;
          return `${who}: ${text}`;
        })
        .join('\n');

    // Self-identification: if the sender open_id equals our own open_id, the message was sent by us.
    const isSelf = (msg: LarkMessage): boolean => {
      if (msg.senderOpenId && msg.senderOpenId === cfg.selfOpenId) {
        return true;
      }
      // Secondary safeguard: the 🤖 prefix.
      return isAgentMessage(msg.content);
    };

    // Trigger check: mention (mentions contains selfOpenId) / prefix / all (accept everything).
    const isTriggered = (msg: LarkMessage): { hit: boolean; text: string } => {
      if (cfg.trigger === 'all') return { hit: true, text: msg.content };
      if (cfg.trigger === 'prefix') {
        if (cfg.triggerPrefix && msg.content.startsWith(cfg.triggerPrefix)) {
          return { hit: true, text: msg.content.slice(cfg.triggerPrefix.length).trim() };
        }
        return { hit: false, text: msg.content };
      }
      // mention
      if (msg.mentions.includes(cfg.selfOpenId)) {
        return { hit: true, text: msg.content };
      }
      return { hit: false, text: msg.content };
    };

    const handle = (msg: LarkMessage, all: LarkMessage[], userText: string): void => {
      log.info(`[${chatName || chatId}] 收到：${preview(userText)}`);
      // Processing indicator: once we detect we should respond, add a reaction first and remove it after the reply is sent (best-effort; failures do not affect the reply).
      // 静默模式不加“处理中”表情（那也是一种对外可见的回应）。
      const reactionId = !quiet && msg.messageId
        ? addReaction(msg.messageId, cfg.reactionEmoji, { as: 'user', profile })
        : null;
      let reply: string;
      // Try command mode first (pure code, no kimi call); only hand off to the agent if nothing matches.
      const dr = dispatchCommand(userText, {
        agentName: agent.name,
        identity: cfg.identity,
        source: this.name,
        chatId,
        senderOpenId: msg.senderOpenId,
      });
      // AP cost per LLM reply in this channel.
      const LLM_AP_COST = 1;
      const senderOpenId = msg.senderOpenId;

      if (dr.handled) {
        log.info(`命令：${dr.command}`);
        reply = dr.reply ?? '';
        // Record command activity for analytics.
        try {
          store.recordActivity('command', senderOpenId || null, chatId, msg.messageId || null, { command: dr.command, args: dr.args ?? [] });
        } catch { /* best-effort */ }
      } else if (quiet) {
        // 静默模式：消息已采集 + 互动已记录，不调用 LLM、不回复。
        reply = '';
        log.info(`[${chatName || chatId}] quiet 模式：已采集，略过 LLM 回复（${preview(userText)}）`);
      } else {
        // AP gating: deduct before calling the LLM; refund on error; show balance in footer on success.
        if (senderOpenId) {
          const spent = store.spendAp(senderOpenId, LLM_AP_COST, 'llm_reply', msg.messageId || undefined);
          if (!spent) {
            reply = '你的 AP 不足，明天 05:00 会自动补到 10，或完成任务赚取。';
          } else {
            try {
              reply = agent.respond({
                message: userText,
                context: buildContext(all, msg.position),
                session: `${cfg.id}-${chatId}`,
                userOpenId: senderOpenId,
                chatId,
                source: this.name,
              });
              reply += store.buildStatusFooter(senderOpenId, -LLM_AP_COST);
            } catch (e) {
              log.error('agent 回复失败（已回退通用回复）：', (e as Error).message);
              store.grantAp(senderOpenId, LLM_AP_COST, 'refund_on_error', msg.messageId || undefined);
              reply = '（抱歉，我这边出错了，请稍后再试。）';
            }
          }
        } else {
          try {
            reply = agent.respond({
              message: userText,
              context: buildContext(all, msg.position),
              session: `${cfg.id}-${chatId}`,
              chatId,
              source: this.name,
            });
          } catch (e) {
            log.error('agent 回复失败（已回退通用回复）：', (e as Error).message);
            reply = '（抱歉，我这边出错了，请稍后再试。）';
          }
        }
      }
      try {
        if (!quiet && reply) {
          // Reply within the original message's thread (do not start a new topic in topic-based chats); fall back to sending to the chat directly when there is no message_id.
          if (msg.messageId) {
            replyText(msg.messageId, cfg.replyPrefix + reply, { as: 'user', profile, inThread: true });
          } else {
            sendText({ chatId }, cfg.replyPrefix + reply, { as: 'user', profile });
          }
          log.info(`[${chatName || chatId}] 已回复：${preview(reply)}`);
        }
      } catch (e) {
        log.error('发送失败：', (e as Error).message);
      } finally {
        if (msg.messageId && reactionId) removeReaction(msg.messageId, reactionId, { as: 'user', profile });
      }
    };

    const pollOnce = (): void => {
      const messages = listMessages(chatId, { pageSize: 20, sort: 'desc', profile });
      const fresh = messages
        .filter((m) => Number.isFinite(m.position) && m.position > (cursor.lastPosition ?? -1))
        .sort((a, b) => a.position - b.position);

      for (const msg of fresh) {
        cursor.lastPosition = msg.position;
        cursor.lastMessageId = msg.messageId;

        // ① Full capture (before self-identification and trigger checks); runs for both internal and external chats.
        if (cfg.capture) {
          try {
            appendTranscript(chatId, {
              message_id: msg.messageId,
              create_time: msg.createTime,
              sender_open_id: msg.senderOpenId,
              sender_name: msg.senderName,
              msg_type: msg.msgType,
              text: msg.content,
              mentions: msg.mentions,
              sender_id_type: msg.senderIdType,
              sender_type: msg.senderType,
              sender_tenant_key: msg.senderTenantKey,
              thread_id: msg.threadId,
              thread_message_position: msg.threadMessagePosition,
              message_position: msg.position,
            });
          } catch (e) {
            log.warn('采集失败：', (e as Error).message);
          }
        }

        // ② Self-identification: skip messages we sent ourselves
        if (isSelf(msg)) {
          saveCursor(key, cursor);
          continue;
        }

        // ③ Trigger check: only respond when permitted for this chat type.
        // External chats only trigger when interactExternal is enabled; collection (①) is always on.
        const createMs = Number(msg.createTime);
        const tooOld = Number.isFinite(createMs) && createMs < this.startedAtMs - STARTUP_GRACE_MS;
        const canInteract = !external || cfg.interactExternal;
        if (!tooOld && msg.msgType === 'text' && canInteract) {
          const { hit, text } = isTriggered(msg);
          if (hit) {
            // Record the interaction best-effort before handing off to the handler.
            if (msg.senderOpenId) {
              try {
                store.recordInteraction(msg.senderOpenId, msg.senderName, chatId, msg.messageId);
              } catch { /* best-effort: do not block reply on gamification errors */ }
            }
            handle(msg, messages, text);
          }
        }
        saveCursor(key, cursor);
      }
    };

    // Backoff state for this chat's poll loop. A single Feishu blip (e.g. code 2200 "Internal Error")
    // self-heals on the next poll, so the poll interval itself IS the retry — we just keep the first
    // few failures quiet (WARN) and only escalate to ERROR + exponential backoff when failures
    // persist (a sustained outage, or we were removed from the chat). Resets to normal on any success.
    let consecutiveFails = 0;
    const MAX_BACKOFF_MS = 60_000;
    // Escalate to ERROR (and stop calling each blip an error) once this many polls fail in a row.
    const ESCALATE_AFTER = 3;
    // Count of CONSECUTIVE "chat inaccessible" polls (kicked / no permission). Unlike a dissolved chat
    // we don't stand down on the first hit — only once it persists this many polls in a row — because
    // the condition may be a transient permission blip and is recoverable (we may be re-added).
    let inaccessibleStreak = 0;
    const INACCESSIBLE_STANDDOWN_AFTER = 3;

    const tick = (): void => {
      if (!isRunning()) return;
      let nextDelay = cfg.pollIntervalMs;
      try {
        pollOnce();
        consecutiveFails = 0; // recovered → back to the normal cadence
        inaccessibleStreak = 0;
      } catch (e) {
        // Dissolved group (232009): permanently gone. Flag it (members→离开), stop this poll loop
        // entirely (no reschedule below), and don't keep logging it as a recurring failure.
        if (isChatGoneError(e)) {
          const n = store.markChatInactive(chatId, 'dissolved');
          log.warn(`[${chatName || chatId}] 群已解散（code 232009），停止轮询；已标记 ${n} 名成员离开。`);
          try { store.recordActivity('chat_dissolved', null, chatId, null); } catch { /* best-effort */ }
          return; // do NOT setTimeout(tick) → this chat's loop ends
        }
        // Inaccessible (kicked out / no permission): possibly recoverable, so stand down only after it
        // persists INACCESSIBLE_STANDDOWN_AFTER consecutive polls. Below threshold → back off and retry.
        if (isChatInaccessibleError(e)) {
          inaccessibleStreak += 1;
          if (inaccessibleStreak >= INACCESSIBLE_STANDDOWN_AFTER) {
            const n = store.markChatInactive(chatId, 'inaccessible');
            log.warn(`[${chatName || chatId}] 已连续 ${inaccessibleStreak} 次无法访问该群（疑似被移出/无权限），停止轮询；已标记 ${n} 名成员离开。重新入群后会在下次重扫/重启时自动恢复。`);
            try { store.recordActivity('chat_inaccessible', null, chatId, null); } catch { /* best-effort */ }
            return; // stand down: no reschedule
          }
          consecutiveFails += 1;
          nextDelay = Math.min(cfg.pollIntervalMs * 2 ** Math.min(consecutiveFails, 5), MAX_BACKOFF_MS);
          log.warn(
            `[${chatName || chatId}] 暂时无法访问该群（第 ${inaccessibleStreak}/${INACCESSIBLE_STANDDOWN_AFTER} 次），${Math.round(nextDelay / 1000)}s 后重试：`,
            (e as Error).message
          );
          if (isRunning()) setTimeout(tick, nextDelay);
          return;
        }
        // Any other failure → require the inaccessible streak to be CONSECUTIVE, so reset it here.
        inaccessibleStreak = 0;
        consecutiveFails += 1;
        const err = e as Error;
        // Unknown (non-LarkApiError) failures are treated as retryable too: the next poll retries.
        const retryable = err instanceof LarkApiError ? err.retryable : true;
        // Slow the loop down on sustained failure so a real outage doesn't flood the log every 4s.
        nextDelay = Math.min(
          cfg.pollIntervalMs * 2 ** Math.min(consecutiveFails, 5),
          MAX_BACKOFF_MS
        );
        const codeTag =
          err instanceof LarkApiError && err.code
            ? `（code=${err.code}${err.logId ? `, log_id=${err.logId}` : ''}）`
            : '';
        // A retryable blip that hasn't repeated is expected and self-healing → keep it at WARN.
        // Persistent or non-retryable failures are real and actionable → ERROR, with backoff noted.
        if (retryable && consecutiveFails < ESCALATE_AFTER) {
          log.warn(`[${chatName || chatId}] 轮询暂时失败，下次轮询自动重试：`, err.message + codeTag);
        } else {
          log.error(
            `[${chatName || chatId}] 轮询连续失败 ${consecutiveFails} 次，${Math.round(nextDelay / 1000)}s 后重试：`,
            err.message + codeTag
          );
        }
      }
      if (isRunning()) setTimeout(tick, nextDelay);
    };
    tick();
  }
}
