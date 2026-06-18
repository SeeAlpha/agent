import type { Agent } from '../core/agent.js';
import type { Channel } from './channel.js';
import type { ResolvedAgent } from '../core/configs.js';
import {
  sendText,
  replyText,
  addReaction,
  removeReaction,
  consumeEvents,
  getUserName,
  type EventConsumer,
} from '../core/lark.js';
import { log, preview } from '../core/log.js';
import { dispatchCommand } from '../core/commands.js';
import * as store from '../core/store.js';
import { append as appendTranscript } from '../core/transcript.js';
import { checkAndFireTriggers } from '../core/events.js';

// After a restart, only respond to messages sent after the startup time; allow some slack for clock skew to avoid replying to historical messages on restart.
const STARTUP_GRACE_MS = 5000;

// AP cost per LLM reply in this channel.
const LLM_AP_COST = 1;

/** A queued LLM reply awaiting its turn in the serial worker. */
interface BotJob {
  messageId?: string;
  chatId: string;
  text: string;
  senderOpenId: string;
  /** Thread (topic) id this message belongs to, if any; scopes both the session and the context. */
  threadId?: string;
  /** Captured conversation backstory (oldest→newest), fed to the agent so a topic reply has context. */
  context?: string;
  /** kimi session key (thread-scoped in topic chats), drives --continue short-term memory. */
  sessionKey: string;
  /** Which reaction is currently shown on the message ('coffee' = queued, 'thinking' = answering). */
  reaction: 'coffee' | 'thinking' | null;
  reactionId: string | null;
  /** Row id in pending_replies (for restart recovery); 0 if not persisted. */
  pendingId: number;
  /** True only on the sender's very first interaction (drives first-time event triggers). */
  isFirstInteraction: boolean;
}

// A reply interrupted by restart is re-run at most this many times before we give up and ask the
// user to resend (guards against a message that crashes the worker every time).
const MAX_RECOVERY_ATTEMPTS = 2;

// ── Feishu bot identity channel (SeeAlpha) ──────────────────────────────
// Uses a lark-cli long connection to consume im.message.receive_v1 (no public webhook needed), with --profile.
// In group chats the bot platform layer only delivers messages where it was @-mentioned, so the trigger is always mention.
// Events are first filtered to the internal-chat whitelist; self-identification uses sender_type==='app'; event_id deduplication; 3-second reconnect.
// On receiving a message → hand off to the agent → reply as the "bot identity", shown as SeeAlpha.

export class FeishuBotChannel implements Channel {
  readonly name = 'feishu-bot';
  private cfg: ResolvedAgent;

  constructor(cfg: ResolvedAgent) {
    this.cfg = cfg;
  }

  run(agent: Agent): Promise<void> {
    const cfg = this.cfg;
    const profile = cfg.larkProfile;
    const internalChatIds = new Set(cfg.chats.map((c) => c.chatId));

    const seen = new Set<string>(); // deduplicate by event_id
    const startedAtMs = Date.now(); // startup time: only respond to messages sent after it
    const channelName = this.name;
    // 静默模式（serve --quiet → AGENT_QUIET）：照常采集消息、记录互动、触发同步等，但绝不回复任何
    // 飞书 p2p/群/@，也不调用 LLM（不耗 kimi、不扣 AP、不加表情）。CLI 频道是独立进程，不受影响。
    const quiet = process.env.AGENT_QUIET === '1';

    // Session key is thread-scoped in topic chats so each topic keeps its own kimi short-term memory
    // (a topic group shares one chat_id across all topics; without this every topic bleeds into one
    // session). Non-topic chats keep the per-chat key.
    const sessionKeyFor = (cid: string, tid?: string): string =>
      tid ? `${cfg.id}-${cid}-${tid}` : `${cfg.id}-${cid}`;

    // Render captured history into a compact "name：text" transcript (oldest→newest) for the prompt.
    // sender_name in the DB is often empty, so fall back to the directory. Keep the newest messages
    // within a char budget so a long thread never blows up the prompt.
    const MAX_CONTEXT_CHARS = 2000;
    const renderContext = (rows: store.MessageRow[]): string => {
      const lines: string[] = [];
      let total = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        const m = rows[i];
        const text = (m.text || '').trim();
        if (!text) continue;
        const name = m.senderName?.trim() || store.memberName(m.senderOpenId) || '某成员';
        const line = `${name}：${text}`;
        if (total + line.length > MAX_CONTEXT_CHARS && lines.length) break;
        total += line.length;
        lines.unshift(line); // keep chronological order while iterating newest→oldest
      }
      return lines.join('\n');
    };

    // ── serial reply worker ─────────────────────────────────────
    // Replies are generated one at a time (a kimi turn can run minutes). Receiving stays async, so a
    // message arriving while another is being answered is acknowledged immediately: it gets the
    // "queued" (coffee) reaction now, and switches to the "thinking" reaction when it's its turn.
    // A message that arrives while the bot is idle goes straight to "thinking" (the original UX).
    const queue: BotJob[] = [];
    let processing = false;

    const setReaction = (job: BotJob, to: 'coffee' | 'thinking'): void => {
      if (!job.messageId || job.reaction === to) return;
      const emoji = to === 'coffee' ? cfg.queuedReactionEmoji : cfg.reactionEmoji;
      try {
        if (job.reactionId) {
          removeReaction(job.messageId, job.reactionId, { as: 'bot', profile });
          job.reactionId = null;
        }
        job.reactionId = addReaction(job.messageId, emoji, { as: 'bot', profile });
        job.reaction = to;
        // Persist the live reaction id so a restart can clear this orphaned reaction.
        if (job.pendingId) store.updatePendingReply(job.pendingId, { reactionId: job.reactionId });
      } catch {
        /* reactions are best-effort; never block a reply on them */
      }
    };

    const clearReaction = (job: BotJob): void => {
      try {
        if (job.messageId && job.reactionId) {
          removeReaction(job.messageId, job.reactionId, { as: 'bot', profile });
        }
      } catch {
        /* best-effort */
      }
      job.reactionId = null;
      job.reaction = null;
    };

    const send = (messageId: string | undefined, chatId: string, reply: string): void => {
      if (!reply) return;
      if (quiet) { log.info(`quiet 模式：不发送回复（${preview(reply)}）`); return; }
      try {
        // Reply within the original message's thread; fall back to sending to the chat when there is no message_id.
        if (messageId) replyText(messageId, cfg.replyPrefix + reply, { as: 'bot', profile, inThread: true });
        else sendText({ chatId }, cfg.replyPrefix + reply, { as: 'bot', profile });
        log.info(`已回复：${preview(reply)}`);
      } catch (e) {
        log.error('发送失败：', (e as Error).message);
      }
    };

    const processJob = async (job: BotJob): Promise<void> => {
      // Check interaction triggers BEFORE answering (e.g. first interaction → welcome event DM).
      // Best-effort: a trigger failure never blocks the reply.
      if (job.senderOpenId) {
        try {
          await checkAndFireTriggers({
            senderOpenId: job.senderOpenId,
            chatId: job.chatId,
            isFirstInteraction: job.isFirstInteraction,
            larkProfile: profile,
          });
        } catch (e) {
          log.error('事件触发检查失败：', (e as Error).message);
        }
      }

      let reply = '';
      if (job.senderOpenId) {
        // AP gating: deduct before calling the LLM; refund on error; show balance in footer on success.
        const spent = store.spendAp(job.senderOpenId, LLM_AP_COST, 'llm_reply', job.messageId ?? undefined);
        if (!spent) {
          reply = '你的 AP 不足，明天 05:00 会自动补到 10，或完成任务赚取。';
        } else {
          // Record the charge so a restart mid-reply can refund it before re-running.
          if (job.pendingId) store.updatePendingReply(job.pendingId, { apSpent: true });
          try {
            reply = await agent.respondAsync({
              message: job.text,
              context: job.context,
              session: job.sessionKey,
              userOpenId: job.senderOpenId,
              chatId: job.chatId,
              source: channelName,
            });
            reply += store.buildStatusFooter(job.senderOpenId, -LLM_AP_COST);
          } catch (e) {
            // Detail (classification, postmortem, ledger) is already logged inside respondAsync(); here
            // we only refund AP and hand the user a short, internal-detail-free notice.
            log.error('agent 回复失败（已回退通用回复）：', (e as Error).message);
            store.grantAp(job.senderOpenId, LLM_AP_COST, 'refund_on_error', job.messageId ?? undefined);
            reply = '（抱歉，我这边出错了，请稍后再试。）';
          }
        }
      } else {
        try {
          reply = await agent.respondAsync({ message: job.text, context: job.context, session: job.sessionKey, chatId: job.chatId, source: channelName });
        } catch (e) {
          log.error('agent 回复失败（已回退通用回复）：', (e as Error).message);
          reply = '（抱歉，我这边出错了，请稍后再试。）';
        }
      }
      send(job.messageId, job.chatId, reply);
    };

    const pump = async (): Promise<void> => {
      if (processing) return;
      const job = queue.shift();
      if (!job) return;
      processing = true;
      try {
        setReaction(job, 'thinking'); // it's this job's turn now → switch queued(coffee) → thinking
        await processJob(job);
      } catch (e) {
        log.error('处理消息失败：', (e as Error).message);
      } finally {
        clearReaction(job);
        // Reply completed (success or handled error) → drop the recovery row.
        if (job.pendingId) store.removePendingReply(job.pendingId);
        processing = false;
        if (queue.length > 0) void pump();
      }
    };

    const handleEvent = (ev: Record<string, any>): void => {
      if (ev.type && ev.type !== 'im.message.receive_v1') return;
      if (ev.message_type && ev.message_type !== 'text') {
        log.info(`· 略过非文字消息（${ev.message_type}）`);
        return;
      }
      const eventId: string | undefined = ev.event_id;
      if (eventId) {
        if (seen.has(eventId)) return;
        seen.add(eventId);
      }
      const chatId: string = ev.chat_id;
      const messageId: string | undefined = ev.message_id ?? ev.id;
      const text: string = (ev.content || '').toString().trim();
      if (!chatId || !text) return;

      // Thread (topic) id: scopes both the session and the context window. The flat event-consume
      // envelope confirmed sender_id; thread_id field name is verified defensively here (debug log
      // surfaces the real shape on the first topic message).
      const threadId: string = ev.thread_id ?? ev.message?.thread_id ?? ev.thread?.thread_id ?? '';
      log.debug(`事件字段：thread_id=${ev.thread_id ?? '∅'} chat_type=${ev.chat_type ?? '∅'}`);

      // Chat whitelist: when listenAll is set, do not filter chats (reply to any @-mention); otherwise only serve chats in the whitelist.
      if (!cfg.listenAll && internalChatIds.size > 0 && !internalChatIds.has(chatId)) {
        log.info(`· 略过白名单外的群消息（${chatId}）`);
        return;
      }

      // Self-identification: skip messages from the app identity (sent by ourselves) to avoid self-triggering.
      const senderType = ev.sender_type ?? ev.sender?.sender_type;
      if (senderType === 'app') {
        return;
      }

      // Only respond to messages sent after startup: skip old messages from before startup (including backlog accumulated while offline and reconnect re-deliveries) to avoid replying to history on restart.
      const createMs = Number(ev.create_time);
      if (Number.isFinite(createMs) && createMs < startedAtMs - STARTUP_GRACE_MS) {
        log.info(`· 略过启动前的旧消息（${preview(text)}）`);
        return;
      }

      log.info(`收到 [${ev.chat_type ?? 'group'}] ${preview(text)}`);

      // Extract the sender open_id from the event envelope (field names vary by SDK version).
      const senderOpenId: string =
        ev.sender_id ??
        ev.sender_open_id ??
        ev.sender?.id ??
        ev.sender?.sender_id?.open_id ??
        ev.open_id ??
        '';

      // Write the message to the transcript database for knowledge-base and context purposes.
      if (cfg.capture && senderOpenId && messageId) {
        try {
          appendTranscript(chatId, {
            message_id: messageId,
            create_time: String(ev.create_time),
            sender_open_id: senderOpenId,
            sender_name: '',
            msg_type: ev.message_type ?? 'text',
            text,
            mentions: [],
            thread_id: threadId || undefined,
            raw: JSON.stringify(ev),
          });
        } catch { /* best-effort */ }
      }

      // Record the interaction best-effort; do not block reply on gamification errors.
      // isFirstInteraction (isNew) drives first-time event triggers (e.g. the welcome event).
      let isFirstInteraction = false;
      if (senderOpenId) {
        try {
          isFirstInteraction = store.recordInteraction(senderOpenId, '', chatId, messageId ?? '').isNew;
        } catch { /* best-effort */ }
        // Backfill the display name from the contact API when the profile has none yet (so event
        // placeholders like {{name}} resolve before the reply is processed).
        try {
          const prof = store.getProfile(senderOpenId);
          if (prof && !prof.name) {
            const fetchedName = getUserName(senderOpenId, cfg.larkProfile);
            if (fetchedName) store.upsertProfileRaw(senderOpenId, fetchedName);
          }
        } catch { /* best-effort */ }
      }

      // Command mode first (pure code, no kimi call): reply instantly, no queue / reaction needed.
      const dr = dispatchCommand(text, {
        agentName: agent.name,
        identity: cfg.identity,
        source: channelName,
        chatId,
        senderOpenId,
      });
      if (dr.handled) {
        log.info(`命令：${dr.command}`);
        try {
          store.recordActivity('command', senderOpenId || null, chatId, messageId ?? null, { command: dr.command, args: dr.args ?? [] });
        } catch { /* best-effort */ }
        send(messageId, chatId, dr.reply ?? '');
        return;
      }

      // 静默模式：消息已采集 + 互动已记录（见上方），到此为止——不进入 LLM 回复队列。
      if (quiet) {
        log.info(`quiet 模式：已采集，略过 LLM 回复（${preview(text)}）`);
        return;
      }

      // Build conversation context from captured history so a topic reply knows the backstory. The
      // bot only receives @-mentioned events (the original post often @-mentions someone else and
      // never reaches this stream), but the user-poll path captured the whole thread into the DB.
      // Thread-scoped when in a topic; otherwise a small recent-chat window. Best-effort: context is
      // an enhancement, never block a reply on it.
      let context = '';
      try {
        const rows = threadId
          ? store.getThreadContext(threadId, { limit: 15, excludeMessageId: messageId })
          : store.getRecentChatMessages(chatId, { limit: 8, excludeMessageId: messageId });
        context = renderContext(rows);
      } catch { /* best-effort */ }

      const sessionKey = sessionKeyFor(chatId, threadId);

      // LLM path → enqueue for the serial worker. React immediately so the sender knows they were
      // seen: "coffee" if they must wait behind another reply, "thinking" if they're up next.
      const job: BotJob = { messageId, chatId, text, senderOpenId, threadId: threadId || undefined, context, sessionKey, reaction: null, reactionId: null, pendingId: 0, isFirstInteraction };
      // Persist BEFORE reacting/answering, so a crash at any point is recoverable on restart.
      job.pendingId = store.addPendingReply({
        agentId: cfg.id,
        channel: channelName,
        chatId,
        messageId: messageId ?? null,
        sessionKey,
        senderOpenId: senderOpenId || null,
        text,
        reactionId: null,
        apSpent: 0,
        attempts: 0,
      });
      const mustWait = processing || queue.length > 0;
      setReaction(job, mustWait ? 'coffee' : 'thinking');
      queue.push(job);
      void pump();
    };

    // ── restart recovery ────────────────────────────────────────
    // Any pending_replies row that survived means a reply was interrupted by a restart/crash. Clear
    // its orphaned reaction, refund the AP it was charged, then re-run it (bypassing the startup
    // grace, since we explicitly owe this answer). The corrupt session the kill may have left is
    // cleaned by the startup sweep + inline self-heal, so the re-run starts clean.
    const recover = (): void => {
      // 静默模式不重发被打断的回复（保留 pending 行，等下次非静默启动再恢复）。
      if (quiet) return;
      let pendings: ReturnType<typeof store.listPendingReplies> = [];
      try {
        pendings = store.listPendingReplies(cfg.id, channelName);
      } catch {
        return;
      }
      if (!pendings.length) return;
      log.info(`恢复 ${pendings.length} 条被重启打断的回复…`);
      for (const p of pendings) {
        // 1) clear the leftover reaction on the original message
        if (p.messageId && p.reactionId) {
          try {
            removeReaction(p.messageId, p.reactionId, { as: 'bot', profile });
          } catch { /* best-effort */ }
        }
        // 2) refund the AP charged before the interruption (the re-run will charge again)
        if (p.apSpent && p.senderOpenId) {
          try {
            store.grantAp(p.senderOpenId, LLM_AP_COST, 'refund_interrupted', p.messageId ?? undefined);
          } catch { /* best-effort */ }
        }
        // 3) give up after too many re-runs (a message that keeps killing the worker)
        if (p.attempts >= MAX_RECOVERY_ATTEMPTS) {
          log.warn(`放弃重试（已 ${p.attempts} 次）：${preview(p.text)}`);
          store.removePendingReply(p.id);
          if (p.messageId) {
            try {
              replyText(p.messageId, cfg.replyPrefix + '（抱歉，刚刚的处理被打断了，请重新问我一次。）', { as: 'bot', profile, inThread: true });
            } catch { /* best-effort */ }
          }
          continue;
        }
        // 4) re-enqueue, reusing the same recovery row (attempts bumped, reaction reset)
        store.updatePendingReply(p.id, { attempts: p.attempts + 1, reactionId: null });
        const job: BotJob = {
          messageId: p.messageId ?? undefined,
          chatId: p.chatId,
          text: p.text,
          senderOpenId: p.senderOpenId ?? '',
          // Reuse the persisted (thread-scoped) session key so the re-run resumes the right topic
          // memory. Context isn't re-derived here — a rare restart-recovery path relies on --continue.
          sessionKey: p.sessionKey || `${cfg.id}-${p.chatId}`,
          reaction: null,
          reactionId: null,
          pendingId: p.id,
          isFirstInteraction: false, // recovered replies never re-fire first-time triggers
        };
        const mustWait = processing || queue.length > 0;
        setReaction(job, mustWait ? 'coffee' : 'thinking');
        queue.push(job);
      }
      void pump();
    };

    log.info(
      `${agent.name} 已上线（飞书 bot 频道，profile=${profile}${quiet ? '，quiet 静默模式：只采集不回复' : ''}）。` +
        (cfg.listenAll ? '在任何群 @它 即可对话' : `在白名单 ${internalChatIds.size} 群里 @它 即可对话`) +
        '。Ctrl+C 结束。'
    );

    const consumer: EventConsumer = consumeEvents(profile, handleEvent);

    // Re-run any replies a previous restart interrupted (clear orphaned reactions, refund AP, retry).
    recover();

    const stop = (): void => {
      consumer.stop();
      log.info('已退出。');
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop); // the supervisor sends SIGTERM on hot restart

    return new Promise(() => {
      /* stays resident until SIGINT */
    });
  }
}
