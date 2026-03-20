'use strict';

const ConfigService = require('./services/ConfigService');
const TaskScheduler = require('./services/TaskScheduler');
const BotBridge = require('./services/BotBridge');
const Logger = require('./services/Logger');
const DbService = require('./services/DbService');
const DouyinDriver = require('./drivers/DouyinDriver');

// Initialize config (dotenv + playwright path auto-fix + dirs)
const config = ConfigService.instance.init();
const logger = Logger.instance;
const db = DbService.instance.init();

const AUTO_REPLY_RULES = [
  {
    keyword: '内参',
    reply_content: '资料准备好了，但是这里发不出去，留下您的号码我加您尽快发给您吧！感谢！',
  },
  {
    keyword: '888',
    reply_content: '你好，留下您的号码，我拉您进群。若已经添加，请私信我一下～',
  },
  {
    keyword: '666',
    reply_content: '收到，资料已经准备好了，您留个联系方式吧。我加您发给您，若已经添加，请给我发个信息～',
  },
  {
    keyword: '999',
    reply_content: '报名线下活动对嘛，您留下您的号码，我帮您备注，给您先占个位置！',
  },
];

function matchAutoReplyRule(content) {
  const text = String(content || '').trim();
  if (!text) return null;
  return AUTO_REPLY_RULES.find((r) => text === r.keyword) || null;
}

// Start API server (src/app.js starts listening on import)
require('./app');

// Bot bridge (Enterprise WeChat long-connection skeleton)
const botBridge = new BotBridge({ logger, token: config.botSecret });
botBridge.onMessage(async (msg) => {
  // Skeleton: wire incoming commands -> enqueue tasks
  logger.info({ msg }, '[BotBridge] incoming message');
});
botBridge.connect();

// Task scheduler: serial queue to ensure only one browser instance at a time
const scheduler = new TaskScheduler({ logger, intervalMs: config.checkIntervalMs });

// Periodic task skeleton (replace with real scan logic)
scheduler.setPeriodicTask('periodicScan', async () => {
  const platform = 'douyin';
  const accountName = 'my_account';
  const startedAt = Date.now();

  logger.info({ platform, accountName }, '[Scan] start');

  const driver = new DouyinDriver();
  let conversationCount = 0;
  let processed = 0;
  let failed = 0;
  let insertedMessages = 0;
  try {
    const summary = await driver.scanConversations(accountName, async (conversation) => {
      const saved = db.saveMessages(conversation.messages || []);
      insertedMessages += saved.inserted;

      const latest = conversation.latestMessage;
      if (!latest) return;

      // 2) Immediate monitoring alert
      if (latest.sender_type === 'customer') {
        logger.warn(
          {
            nickname: conversation.nickname || conversation.user_nickname || conversation.user_id,
            conversation_key: conversation.conversation_key,
            latest_content: latest.content,
            latest_time: latest.time_text || latest.time || '',
          },
          '[Alert] Latest message from customer'
        );
        botBridge.send({
          type: 'customer_latest_message',
          nickname: conversation.nickname || conversation.user_nickname || conversation.user_id,
          conversation_key: conversation.conversation_key,
          content: latest.content,
        });
      }

      // 3) Strategic auto-reply with idempotency
      const rule = latest.sender_type === 'customer' ? matchAutoReplyRule(latest.content) : null;
      if (rule) {
        const latestUid = db.buildMessageUid(latest);
        const alreadyHandled = db.hasAutomatedReplyForMessage(latestUid);
        if (!alreadyHandled) {
          try {
            await driver.sendMessage(rule.reply_content);
            db.markAutomatedReplyHandled(latestUid, rule.reply_content);
            logger.warn(
              {
                nickname: conversation.nickname || conversation.user_nickname || conversation.user_id,
                conversation_key: conversation.conversation_key,
                trigger: rule.keyword,
              },
              '[AutoReply] sent'
            );
            botBridge.send({
              type: 'auto_reply_sent',
              nickname: conversation.nickname || conversation.user_nickname || conversation.user_id,
              conversation_key: conversation.conversation_key,
              trigger: rule.keyword,
            });
          } catch (err) {
            logger.error(
              {
                err,
                nickname: conversation.nickname || conversation.user_nickname || conversation.user_id,
              },
              '[AutoReply] failed'
            );
            await driver.captureScreenshot(`autoreply_fail_${conversation.nickname || conversation.user_id || 'unknown'}`)
              .catch(() => {});
          }
        }
      }
    });
    conversationCount = summary.conversationCount || 0;
    processed = summary.processed || 0;
    failed = summary.failed || 0;
  } catch (err) {
    logger.error({ err, platform, accountName }, '[Scan] conversation scan failed');
    throw err;
  } finally {
    await driver.cleanup?.().catch(() => {});
  }

  logger.info(
    {
      platform,
      accountName,
      conversationCount,
      processed,
      failed,
      insertedMessages,
      durationMs: Date.now() - startedAt,
    },
    '[Scan] done'
  );
});

scheduler.start();

process.on('SIGINT', () => {
  logger.warn('[Main] SIGINT received, shutting down...');
  scheduler.stop();
  botBridge.disconnect();
  process.exit(0);
});

process.on('SIGTERM', () => {
  logger.warn('[Main] SIGTERM received, shutting down...');
  scheduler.stop();
  botBridge.disconnect();
  process.exit(0);
});

