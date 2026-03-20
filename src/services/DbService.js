'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const Logger = require('./Logger');

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function parseUnreadCount(unread) {
  const s = String(unread || '').trim();
  if (!s) return 0;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

class DbService {
  static _instance = null;

  static get instance() {
    if (!DbService._instance) DbService._instance = new DbService();
    return DbService._instance;
  }

  constructor() {
    this.logger = Logger.instance.child({ module: 'DbService' });
    this._db = null;
    this._stmts = null;
  }

  init() {
    if (this._db) return this;

    const dataDir = path.join(__dirname, '..', '..', 'data');
    ensureDir(dataDir);
    const dbPath = path.join(dataDir, 'app.db');

    this._db = new Database(dbPath);
    this._db.pragma('journal_mode = WAL');
    this._db.pragma('synchronous = NORMAL');
    this._db.pragma('temp_store = MEMORY');

    this._db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_uid TEXT,
        conversation_key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_nickname TEXT,
        content TEXT,
        sender_type TEXT NOT NULL CHECK (sender_type IN ('customer', 'agent')),
        timestamp INTEGER NOT NULL,
        conversation_time_text TEXT,
        conversation_time_ms INTEGER,
        is_automated INTEGER NOT NULL DEFAULT 0,
        automated_reply_sent INTEGER NOT NULL DEFAULT 0,
        automated_reply_at_ms INTEGER,
        automated_reply_content TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_unique
        ON messages(msg_uid);

      CREATE INDEX IF NOT EXISTS idx_messages_conv_time
        ON messages(conversation_key, timestamp);

      CREATE TABLE IF NOT EXISTS message_threads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        account_name TEXT NOT NULL,
        sender TEXT NOT NULL,

        first_unreplied_time_ms INTEGER,
        is_replied INTEGER NOT NULL DEFAULT 0,
        replied_time_ms INTEGER,
        response_time_ms INTEGER,

        last_unread_count INTEGER NOT NULL DEFAULT 0,
        last_message_content TEXT,
        last_message_time_text TEXT,
        last_seen_time_ms INTEGER NOT NULL,

        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,

        UNIQUE(platform, account_name, sender)
      );

      CREATE INDEX IF NOT EXISTS idx_threads_unreplied
        ON message_threads(platform, account_name, is_replied, first_unreplied_time_ms);
    `);

    // Lightweight migration for existing messages table.
    const cols = this._db.prepare(`PRAGMA table_info(messages)`).all().map((c) => c.name);
    const ensureCol = (name, ddl) => {
      if (!cols.includes(name)) this._db.exec(`ALTER TABLE messages ADD COLUMN ${ddl}`);
    };
    ensureCol('msg_uid', 'msg_uid TEXT');
    ensureCol('conversation_time_text', 'conversation_time_text TEXT');
    ensureCol('conversation_time_ms', 'conversation_time_ms INTEGER');
    ensureCol('is_automated', 'is_automated INTEGER NOT NULL DEFAULT 0');
    ensureCol('automated_reply_sent', 'automated_reply_sent INTEGER NOT NULL DEFAULT 0');
    ensureCol('automated_reply_at_ms', 'automated_reply_at_ms INTEGER');
    ensureCol('automated_reply_content', 'automated_reply_content TEXT');
    this._db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_unique ON messages(msg_uid);`);

    this._stmts = {
      insertMessage: this._db.prepare(`
        INSERT OR IGNORE INTO messages (
          msg_uid,
          conversation_key,
          user_id,
          user_nickname,
          content,
          sender_type,
          timestamp,
          conversation_time_text,
          conversation_time_ms,
          is_automated
        ) VALUES (
          @msg_uid,
          @conversation_key,
          @user_id,
          @user_nickname,
          @content,
          @sender_type,
          @timestamp,
          @conversation_time_text,
          @conversation_time_ms,
          @is_automated
        )
      `),
      getByMsgUid: this._db.prepare(`
        SELECT *
        FROM messages
        WHERE msg_uid = ?
        LIMIT 1
      `),
      markAutomatedReplySent: this._db.prepare(`
        UPDATE messages
        SET automated_reply_sent = 1,
            automated_reply_at_ms = @automated_reply_at_ms,
            automated_reply_content = @automated_reply_content
        WHERE msg_uid = @msg_uid
      `),
      refreshMessageMetaByUid: this._db.prepare(`
        UPDATE messages
        SET
          user_nickname = COALESCE(@user_nickname, user_nickname),
          conversation_time_text = COALESCE(@conversation_time_text, conversation_time_text),
          conversation_time_ms = COALESCE(@conversation_time_ms, conversation_time_ms)
        WHERE msg_uid = @msg_uid
      `),
      getLatestMessageByConversation: this._db.prepare(`
        SELECT *
        FROM messages
        WHERE conversation_key = ?
        ORDER BY timestamp DESC, id DESC
        LIMIT 1
      `),
      avgResponseTime: this._db.prepare(`
        WITH first_customer AS (
          SELECT
            conversation_key,
            user_id,
            MIN(timestamp) AS customer_ts
          FROM messages
          WHERE sender_type = 'customer'
            AND timestamp >= @start_ts
          GROUP BY conversation_key, user_id
        ),
        first_agent AS (
          SELECT
            fc.conversation_key,
            fc.user_id,
            MIN(m.timestamp) AS agent_ts
          FROM first_customer fc
          JOIN messages m
            ON m.conversation_key = fc.conversation_key
           AND m.user_id = fc.user_id
           AND m.sender_type = 'agent'
           AND m.timestamp > fc.customer_ts
          GROUP BY fc.conversation_key, fc.user_id
        )
        SELECT
          COUNT(*) AS matched_count,
          AVG(first_agent.agent_ts - first_customer.customer_ts) AS avg_response_ms
        FROM first_customer
        JOIN first_agent
          ON first_agent.conversation_key = first_customer.conversation_key
         AND first_agent.user_id = first_customer.user_id
      `),
      customerConversationCount: this._db.prepare(`
        SELECT COUNT(*) AS total
        FROM (
          SELECT conversation_key, user_id
          FROM messages
          WHERE sender_type = 'customer' AND timestamp >= ?
          GROUP BY conversation_key, user_id
        )
      `),
      getThread: this._db.prepare(`
        SELECT *
        FROM message_threads
        WHERE platform = ? AND account_name = ? AND sender = ?
      `),
      insertThread: this._db.prepare(`
        INSERT INTO message_threads (
          platform, account_name, sender,
          first_unreplied_time_ms, is_replied, replied_time_ms, response_time_ms,
          last_unread_count, last_message_content, last_message_time_text,
          last_seen_time_ms, created_at_ms, updated_at_ms
        ) VALUES (
          @platform, @account_name, @sender,
          @first_unreplied_time_ms, @is_replied, @replied_time_ms, @response_time_ms,
          @last_unread_count, @last_message_content, @last_message_time_text,
          @last_seen_time_ms, @created_at_ms, @updated_at_ms
        )
      `),
      updateThread: this._db.prepare(`
        UPDATE message_threads
        SET
          first_unreplied_time_ms = @first_unreplied_time_ms,
          is_replied = @is_replied,
          replied_time_ms = @replied_time_ms,
          response_time_ms = @response_time_ms,
          last_unread_count = @last_unread_count,
          last_message_content = @last_message_content,
          last_message_time_text = @last_message_time_text,
          last_seen_time_ms = @last_seen_time_ms,
          updated_at_ms = @updated_at_ms
        WHERE platform = @platform AND account_name = @account_name AND sender = @sender
      `),
    };

    this.logger.info({ dbPath }, 'SQLite ready');
    return this;
  }

  buildMessageUid(msg) {
    const raw = [
      String(msg?.conversation_key || ''),
      String(msg?.user_id || ''),
      String(msg?.content || ''),
      String(msg?.timestamp || ''),
    ].join('|');
    return crypto.createHash('sha1').update(raw).digest('hex');
  }

  /**
   * Save multiple messages idempotently with INSERT OR IGNORE.
   * @param {Array<{
   *  conversation_key: string,
   *  user_id: string|number,
   *  user_nickname?: string,
   *  content?: string,
   *  sender_type: 'customer'|'agent',
   *  timestamp: number,
   *  is_automated?: boolean|number
   * }>} messages
   * @returns {{inserted: number, ignored: number, rows: Array<{msg_uid: string, inserted: boolean}>}}
   */
  saveMessages(messages = []) {
    this.init();
    let inserted = 0;
    const rows = [];

    const tx = this._db.transaction(() => {
      for (const msg of messages) {
        const conversationKey = String(msg?.conversation_key || '').trim();
        const userId = String(msg?.user_id || '').trim();
        const senderType = String(msg?.sender_type || '').trim();
        const ts = Number(msg?.timestamp);
        if (!conversationKey || !userId) continue;
        if (!['customer', 'agent'].includes(senderType)) continue;
        if (!Number.isFinite(ts) || ts <= 0) continue;

        const msgUid = this.buildMessageUid({
          conversation_key: conversationKey,
          user_id: userId,
          content: msg?.content || '',
          timestamp: Math.floor(ts),
        });
        const info = this._stmts.insertMessage.run({
          msg_uid: msgUid,
          conversation_key: conversationKey,
          user_id: userId,
          user_nickname: msg.user_nickname ? String(msg.user_nickname) : null,
          content: msg.content ? String(msg.content) : null,
          sender_type: senderType,
          timestamp: Math.floor(ts),
          conversation_time_text: msg.conversation_time_text ? String(msg.conversation_time_text) : null,
          conversation_time_ms:
            Number.isFinite(Number(msg.conversation_time_ms)) && Number(msg.conversation_time_ms) > 0
              ? Math.floor(Number(msg.conversation_time_ms))
              : null,
          is_automated: msg.is_automated ? 1 : 0,
        });
        const didInsert = info.changes > 0;
        if (didInsert) inserted++;
        if (!didInsert) {
          this._stmts.refreshMessageMetaByUid.run({
            msg_uid: msgUid,
            user_nickname: msg.user_nickname ? String(msg.user_nickname) : null,
            conversation_time_text: msg.conversation_time_text ? String(msg.conversation_time_text) : null,
            conversation_time_ms:
              Number.isFinite(Number(msg.conversation_time_ms)) && Number(msg.conversation_time_ms) > 0
                ? Math.floor(Number(msg.conversation_time_ms))
                : null,
          });
        }
        rows.push({ msg_uid: msgUid, inserted: didInsert });
      }
    });

    tx();
    return {
      inserted,
      ignored: Math.max(0, messages.length - inserted),
      rows,
    };
  }

  /**
   * Persist one message row.
   * Uses INSERT OR IGNORE with a composite unique index.
   *
   * @param {{
   *  conversation_key: string,
   *  user_id: string | number,
   *  user_nickname?: string,
   *  content?: string,
   *  sender_type: 'customer' | 'agent',
   *  timestamp: number
   * }} msg
   * @returns {{inserted: boolean}}
   */
  saveMessage(msg) {
    const res = this.saveMessages([msg]);
    return { inserted: res.inserted > 0 };
  }

  hasAutomatedReplyForMessage(msgUid) {
    this.init();
    const row = this._stmts.getByMsgUid.get(String(msgUid || '').trim());
    return !!row && Number(row.automated_reply_sent || 0) === 1;
  }

  markAutomatedReplyHandled(msgUid, replyContent) {
    this.init();
    this._stmts.markAutomatedReplySent.run({
      msg_uid: String(msgUid || '').trim(),
      automated_reply_at_ms: Date.now(),
      automated_reply_content: String(replyContent || ''),
    });
  }

  getLatestMessageByConversation(conversationKey) {
    this.init();
    return this._stmts.getLatestMessageByConversation.get(String(conversationKey || '').trim()) || null;
  }

  /**
   * Average response time (ms) over the last N days.
   * For each conversation:
   * - find first customer message
   * - find first subsequent agent message
   * - compute gap
   *
   * @param {number} days
   * @returns {{
   *  days: number,
   *  avgResponseMs: number | null,
   *  avgResponseMinutes: number | null,
   *  matchedConversations: number,
   *  totalCustomerConversations: number
   * }}
   */
  getAverageResponseTime(days = 7) {
    this.init();
    const d = Number(days);
    const safeDays = Number.isFinite(d) && d > 0 ? d : 7;
    const startTs = Date.now() - safeDays * 24 * 60 * 60 * 1000;

    const avgRow = this._stmts.avgResponseTime.get({ start_ts: startTs });
    const totalRow = this._stmts.customerConversationCount.get(startTs);

    const avgResponseMs =
      avgRow && avgRow.avg_response_ms !== null && avgRow.avg_response_ms !== undefined
        ? Number(avgRow.avg_response_ms)
        : null;

    return {
      days: safeDays,
      avgResponseMs,
      avgResponseMinutes: avgResponseMs === null ? null : avgResponseMs / 60000,
      matchedConversations: Number(avgRow?.matched_count || 0),
      totalCustomerConversations: Number(totalRow?.total || 0),
    };
  }

  /**
   * Process one scan result and update reply stats.
   *
   * Heuristic:
   * - unread_count > 0  => "unreplied"
   * - unread_count == 0 => "replied"
   *
   * @param {string} platform
   * @param {string} accountName
   * @param {Array<{sender: string, content: string, time: string, unread?: string}>} threads
   * @returns {{newThreads: number, newlyUnreplied: number, newlyReplied: number}}
   */
  processScan(platform, accountName, threads) {
    this.init();
    const now = Date.now();

    let newThreads = 0;
    let newlyUnreplied = 0;
    let newlyReplied = 0;

    const tx = this._db.transaction(() => {
      for (const t of threads || []) {
        const sender = String(t.sender || '').trim();
        if (!sender) continue;

        const unreadCount = parseUnreadCount(t.unread);
        const row = this._stmts.getThread.get(platform, accountName, sender);

        if (!row) {
          newThreads++;

          const firstUnreplied = unreadCount > 0 ? now : null;
          const isReplied = unreadCount > 0 ? 0 : 1;
          const repliedTime = unreadCount > 0 ? null : now;
          const responseTime = firstUnreplied && repliedTime ? repliedTime - firstUnreplied : null;

          if (unreadCount > 0) newlyUnreplied++;

          this._stmts.insertThread.run({
            platform,
            account_name: accountName,
            sender,
            first_unreplied_time_ms: firstUnreplied,
            is_replied: isReplied,
            replied_time_ms: repliedTime,
            response_time_ms: responseTime,
            last_unread_count: unreadCount,
            last_message_content: t.content ?? null,
            last_message_time_text: t.time ?? null,
            last_seen_time_ms: now,
            created_at_ms: now,
            updated_at_ms: now,
          });
          continue;
        }

        let firstUnreplied = row.first_unreplied_time_ms;
        let isReplied = row.is_replied;
        let repliedTime = row.replied_time_ms;
        let responseTime = row.response_time_ms;

        if (unreadCount > 0) {
          // New unreplied window starts (or restarts after being replied)
          if (!firstUnreplied || isReplied === 1) {
            firstUnreplied = now;
            isReplied = 0;
            repliedTime = null;
            responseTime = null;
            newlyUnreplied++;
          }
        } else {
          // Mark replied if previously unreplied
          if (isReplied === 0 && firstUnreplied) {
            isReplied = 1;
            repliedTime = now;
            responseTime = now - firstUnreplied;
            newlyReplied++;
          } else if (isReplied !== 1) {
            // Normalize
            isReplied = 1;
          }
        }

        this._stmts.updateThread.run({
          platform,
          account_name: accountName,
          sender,
          first_unreplied_time_ms: firstUnreplied,
          is_replied: isReplied,
          replied_time_ms: repliedTime,
          response_time_ms: responseTime,
          last_unread_count: unreadCount,
          last_message_content: t.content ?? null,
          last_message_time_text: t.time ?? null,
          last_seen_time_ms: now,
          updated_at_ms: now,
        });
      }
    });

    tx();

    return { newThreads, newlyUnreplied, newlyReplied };
  }
}

module.exports = DbService;

