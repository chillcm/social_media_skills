'use strict';

const path = require('path');
const BaseDriver = require('./BaseDriver');
const Logger = require('../services/Logger');

const URLS = {
  home: 'https://creator.douyin.com/',
  upload: 'https://creator.douyin.com/creator-micro/content/upload',
  messages: 'https://creator.douyin.com/creator-micro/data/following/chat',
};

const SELECTORS = {
  conversationItem: 'li.semi-list-item',
  conversationName: '[class*="item-header-name"]',
  conversationTime: '[class*="item-header-time"]',
  conversationUnread: 'span.semi-badge-count',
  chatPane: 'div[class*="chat-content"][aria-hidden="false"]',
  bubble: '[class^="box-item-message-"], [class*=" box-item-message-"]',
  input: '[contenteditable="true"]',
  sendButton: 'button.chat-btn, button:has-text("发送")',
};

// 最长等待扫码时间（3 分钟）
const LOGIN_TIMEOUT = 3 * 60 * 1000;

class DouyinDriver extends BaseDriver {
  constructor() {
    super();
    this.logger = Logger.instance.child({ module: 'DouyinDriver' });
  }

  _extractConversationKeys(text) {
    if (!text) return [];
    const matches = String(text).match(/\d+:\d+:\d+:\d+/g) || [];
    return Array.from(new Set(matches));
  }

  _parseConversationKey(conversationKey) {
    const parts = String(conversationKey || '').split(':');
    return {
      conversation_key: conversationKey || '',
      user_id: parts[2] || '',
      conversation_id: parts[3] || '',
    };
  }

  _normalizeTimeToUnix(timeText, now = Date.now()) {
    const text = String(timeText || '').trim();
    if (!text) return now;

    const nowDate = new Date(now);
    const FIVE_MIN_MS = 5 * 60 * 1000;
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;

    // HH:mm -> today
    const hhmm = text.match(/^(\d{1,2}):(\d{2})$/);
    if (hhmm) {
      const d = new Date(nowDate);
      d.setHours(Number(hhmm[1]), Number(hhmm[2]), 0, 0);
      let ts = d.getTime();
      // If parsed time is in the near future, it likely belongs to yesterday.
      if (ts > now + FIVE_MIN_MS) ts -= ONE_DAY_MS;
      return ts;
    }

    // MM-DD or M-D -> current year
    const mmdd = text.match(/^(\d{1,2})-(\d{1,2})$/);
    if (mmdd) {
      const d = new Date(nowDate);
      d.setMonth(Number(mmdd[1]) - 1, Number(mmdd[2]));
      d.setHours(0, 0, 0, 0);
      let ts = d.getTime();
      // If this date is in the future, treat it as previous year.
      if (ts > now + ONE_DAY_MS) {
        d.setFullYear(d.getFullYear() - 1);
        ts = d.getTime();
      }
      return ts;
    }

    // YYYY-M-D
    const ymd = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (ymd) {
      const d = new Date(
        Number(ymd[1]),
        Number(ymd[2]) - 1,
        Number(ymd[3]),
        0,
        0,
        0,
        0
      );
      return d.getTime();
    }

    // 昨天 HH:mm
    const yest = text.match(/^昨天\s*(\d{1,2}):(\d{2})$/);
    if (yest) {
      const d = new Date(nowDate);
      d.setDate(d.getDate() - 1);
      d.setHours(Number(yest[1]), Number(yest[2]), 0, 0);
      return d.getTime();
    }

    // 星期X HH:mm / 周X HH:mm -> most recent same weekday
    const week = text.match(/^(?:星期|周)([一二三四五六日天])\s*(\d{1,2}):(\d{2})$/);
    if (week) {
      const map = {
        日: 0, 天: 0,
        一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6,
      };
      const target = map[week[1]];
      const hour = Number(week[2]);
      const minute = Number(week[3]);
      const cur = nowDate.getDay();
      let deltaDays = (cur - target + 7) % 7;
      const d = new Date(nowDate);
      d.setDate(d.getDate() - deltaDays);
      d.setHours(hour, minute, 0, 0);
      // if still in future (same weekday but later time), fallback one week.
      if (d.getTime() > now + FIVE_MIN_MS) {
        d.setDate(d.getDate() - 7);
      }
      return d.getTime();
    }

    return now;
  }

  _tryNormalizeListTimeToUnix(timeText, now = Date.now()) {
    const text = String(timeText || '').trim();
    if (!text) return null;
    if (
      /^(\d{1,2}:\d{2})$/.test(text) ||
      /^(\d{1,2}-\d{1,2})$/.test(text) ||
      /^(\d{4}-\d{1,2}-\d{1,2})$/.test(text) ||
      /^(?:星期|周)[一二三四五六日天]\s*\d{1,2}:\d{2}$/.test(text)
    ) {
      return this._normalizeTimeToUnix(text, now);
    }
    return null;
  }

  /**
   * 打开抖音创作者平台，等待用户扫码完成登录，然后保存 session
   * @param {string} accountName  用于标识本次登录的账号名（对应 auth/<accountName>.json）
   */
  async login(accountName) {
    // 持久化模式：profile 存于 user_data/<accountName>，登录后自动保留
    await this.launch(accountName);
    const page = this.page;

    this.logger.info('Opening Douyin creator platform...');
    await page.goto(URLS.home, { waitUntil: 'domcontentloaded' });

    // 若 profile 已有登录态则直接跳过扫码等待
    const alreadyLoggedIn = page.url().includes('/creator-micro/');
    if (alreadyLoggedIn) {
      this.logger.info('Already logged in via persistent profile, skipping QR scan.');
      return;
    }

    // 等待二维码出现
    await page.waitForSelector('canvas[aria-label], img[class*="qrcode"], div[class*="qrcode"]', {
      timeout: 15_000,
    }).catch(() => {});

    this.logger.info('Please scan the QR code in the browser window to log in...');

    // 注意：waitForFunction(fn, arg, options)，arg 必须显式传 undefined
    await page.waitForFunction(
      () => window.location.href.includes('/creator-micro/'),
      undefined,
      { timeout: LOGIN_TIMEOUT, polling: 1000 }
    );

    this.logger.info('Login detected. Profile data auto-saved to user_data/.');
    await this.randomDelay();
    this.logger.info({ accountName }, 'Login successful');
  }

  /**
   * 检测并关闭"完善作品信息"类弹窗（如有）
   * 抖音偶发性弹出此 modal，需先关闭才能继续操作
   * @param {import('playwright').Page} page
   * @returns {Promise<boolean>} 是否关闭了弹窗
   */
  async _dismissInfoPopupIfPresent(page) {
    // 弹窗容器：class 含 modal / dialog / popup
    const modalSel = 'div[class*="modal"], div[class*="dialog"], div[class*="Modal"], div[class*="Dialog"]';
    // 关闭按钮优先级：跳过 > 我知道了 > 关闭 > × 图标
    const closeSel = [
      'button:has-text("跳过")',
      'button:has-text("我知道了")',
      'button:has-text("关闭")',
      'button:has-text("取消")',
      '[class*="close-btn"], [class*="closeBtn"], [class*="modal-close"], [aria-label="关闭"]',
    ].join(', ');

    // 短暂等待，看弹窗是否出现（最多 3 秒，不强制要求存在）
    const modal = await page.locator(modalSel).first().waitFor({ state: 'visible', timeout: 3_000 })
      .then(() => true)
      .catch(() => false);

    if (!modal) return false;

    // 弹窗文字确认（避免误关其他 modal）
    const text = await page.locator(modalSel).first().innerText().catch(() => '');
    if (!text.includes('完善') && !text.includes('作品信息') && !text.includes('补充')) {
      this.logger.debug('Modal detected but not an info popup, skipping dismiss.');
      return false;
    }

    this.logger.info('"完善作品信息" popup detected, closing it...');
    const closeBtn = page.locator(closeSel).first();
    await closeBtn.waitFor({ state: 'visible', timeout: 3_000 });
    await closeBtn.click();
    // 等弹窗消失
    await page.locator(modalSel).first().waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {});
    this.logger.info('Popup dismissed.');
    return true;
  }

  /**
   * 使用已保存的 session 发布视频
   * @param {string} accountName  账号名
   * @param {string} videoPath    本地视频文件的绝对路径
   * @param {string} title        视频标题
   */
  async publish(accountName, videoPath, title) {
    await this.loadState(accountName);
    const page = this.page;

    const absoluteVideoPath = path.resolve(videoPath);
    this.logger.info('Navigating to upload page...');
    await page.goto(URLS.upload, { waitUntil: 'domcontentloaded' });

    // ── 1. 上传视频文件 ──────────────────────────────────────────────
    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.waitFor({ state: 'attached', timeout: 20_000 });
    await fileInput.setInputFiles(absoluteVideoPath);
    this.logger.info('Video file selected, waiting for upload to complete...');

    // 等待标题输入框出现（视频转码完成的信号）
    await page.waitForSelector(
      'input[placeholder*="标题"], textarea[placeholder*="标题"], div[class*="title"] input',
      { timeout: 120_000 }
    );
    this.logger.info('Upload complete, title input is visible.');

    // ── 1.5 检测并关闭"完善作品信息"弹窗 ────────────────────────────
    await this._dismissInfoPopupIfPresent(page);
    await this.randomDelay();

    // ── 2. 填写标题 ──────────────────────────────────────────────────
    const titleInput = page.locator(
      'input[placeholder*="标题"], textarea[placeholder*="标题"], div[class*="title"] input'
    ).first();
    await titleInput.click({ clickCount: 3 }); // 全选后覆盖
    await titleInput.fill(title);
    this.logger.info({ title }, 'Title filled');
    await this.randomDelay();

    // ── 3. 点击发布前再次检测弹窗 ────────────────────────────────────
    await this._dismissInfoPopupIfPresent(page);

    // ── 4. 点击发布 ──────────────────────────────────────────────────
    const publishBtn = page.locator(
      'button:has-text("发布"), button:has-text("提交发布")'
    ).last();
    await publishBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await publishBtn.click();
    this.logger.info('Publish button clicked, waiting for confirmation...');

    // ── 5. 发布后弹窗（二次确认 / 风险提示）────────────────────────
    await this._dismissInfoPopupIfPresent(page);

    // 等待发布成功提示或页面跳转
    await page.waitForFunction(
      () =>
        document.body.innerText.includes('发布成功') ||
        window.location.href.includes('manage'),
      undefined,
      { timeout: 30_000, polling: 1000 }
    ).catch(() => {
      this.logger.warn('Publish success signal not detected—please verify manually.');
    });

    this.logger.info('Video published successfully.');
    await this.close();
  }

  /**
   * 进入互动管理，抓取最新私信列表
   * @param {string} accountName
   * @returns {Promise<Array<{sender: string, content: string, time: string}>>}
   */
  async getMessages(accountName) {
    await this.loadState(accountName);
    const page = this.page;
    const conversationKeySet = new Set();

    this.logger.info('Navigating to private messages...');
    page.on('request', (req) => {
      const url = req.url();
      if (!/chat|message|following|conversation/i.test(url)) return;
      const postData = req.postData() || '';
      for (const key of this._extractConversationKeys(`${url}\n${postData}`)) {
        conversationKeySet.add(key);
      }
    });

    page.on('response', async (res) => {
      const url = res.url();
      if (!/chat|message|following|conversation/i.test(url)) return;
      let text = '';
      try {
        const ct = String(res.headers()['content-type'] || '').toLowerCase();
        if (ct.includes('application/json')) {
          text = JSON.stringify(await res.json());
        } else {
          text = await res.text();
        }
      } catch {
        return;
      }
      for (const key of this._extractConversationKeys(`${url}\n${text}`)) {
        conversationKeySet.add(key);
      }
    });

    await page.goto(URLS.messages, { waitUntil: 'load', timeout: 30_000 });

    const firstConversation = page.locator(SELECTORS.conversationItem).first();
    const hasItems = await firstConversation.waitFor({ state: 'visible', timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    if (!hasItems) {
      this.logger.info('No message items found — inbox is likely empty.');
      await this.close();
      return [];
    }

    // open first conversation physically
    await firstConversation.click({ timeout: 8_000 }).catch(() => {});
    await page.waitForTimeout(3_000);

    // wait detail pane input (robust selector from exploration)
    await page.locator(SELECTORS.input).first().waitFor({ state: 'visible', timeout: 20_000 })
      .catch(() => this.logger.warn('Input not visible after opening conversation, continue best-effort.'));

    const chatPane = page.locator(SELECTORS.chatPane).first();
    const paneBox = await chatPane.boundingBox().catch(() => null);
    const midX = paneBox ? paneBox.x + paneBox.width / 2 : 0;

    // fallback metadata from selected left conversation
    const selectedMeta = await firstConversation.evaluate((row, selectors) => {
      return {
        user_nickname: row.querySelector(selectors.conversationName)?.textContent?.trim() || '',
        time_text: row.querySelector(selectors.conversationTime)?.textContent?.trim() || '',
        unread: row.querySelector(selectors.conversationUnread)?.textContent?.trim() || '',
      };
    }, SELECTORS).catch(() => ({ user_nickname: '', time_text: '', unread: '' }));

    const bubbleLocator = chatPane.locator(SELECTORS.bubble);
    const bubbleCount = await bubbleLocator.count();
    const conversationKey = Array.from(conversationKeySet)[0] || '';
    const keyParts = this._parseConversationKey(conversationKey);

    const messages = [];
    for (let i = 0; i < bubbleCount; i++) {
      const bubble = bubbleLocator.nth(i);
      const box = await bubble.boundingBox().catch(() => null);
      if (!box) continue;

      const content = await bubble.innerText().then((s) => s.trim()).catch(() => '');
      const senderType = box.x > midX ? 'agent' : 'customer';

      const rawTime = selectedMeta.time_text || '';
      const timestamp = this._normalizeTimeToUnix(rawTime);
      messages.push({
        conversation_key: conversationKey,
        user_id: keyParts.user_id || selectedMeta.user_nickname || accountName,
        conversation_id: keyParts.conversation_id || '',
        user_nickname: selectedMeta.user_nickname || '',
        content: content || '[图片/表情]',
        sender_type: senderType,
        timestamp,
        // backward-compatible fields
        sender: senderType === 'agent' ? 'agent' : (selectedMeta.user_nickname || keyParts.user_id || 'customer'),
        time: rawTime,
        unread: selectedMeta.unread || '',
      });
    }

    // fallback: if no bubbles found, keep prior list behavior minimally
    if (!messages.length) {
      const rows = await page.locator(SELECTORS.conversationItem).evaluateAll((items, selectors) => {
        return items.map((row) => {
          const sender = row.querySelector(selectors.conversationName)?.textContent?.trim() || '';
          const time = row.querySelector(selectors.conversationTime)?.textContent?.trim() || '';
          const content = row.querySelector('[class*="item-content"]')?.textContent?.trim() || '[表情/图片]';
          const unread = row.querySelector(selectors.conversationUnread)?.textContent?.trim() || '';
          return { sender, content, time, unread };
        }).filter((m) => m.sender);
      }, SELECTORS).catch(() => []);

      for (const row of rows) {
        messages.push({
          ...row,
          conversation_key: conversationKey,
          user_id: keyParts.user_id || row.sender,
          conversation_id: keyParts.conversation_id || '',
          user_nickname: row.sender,
          sender_type: 'customer',
          timestamp: this._normalizeTimeToUnix(row.time),
        });
      }
    }

    this.logger.info({
      conversationKey,
      bubbleCount,
      extracted: messages.length,
      midX,
    }, 'Fetched messages with robust selectors');

    await this.close();
    return messages;
  }

  normalizeTimeToUnix(timeText, now = Date.now()) {
    return this._normalizeTimeToUnix(timeText, now);
  }

  async _waitForConversationList(page, timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const count = await page.locator(SELECTORS.conversationItem).count();
      if (count > 0) return true;
      // try switching category tabs to trigger data load
      for (const tab of ['朋友私信', '陌生人私信', '群消息', '朋友私信']) {
        const loc = page.locator(`text=${tab}`).first();
        if (await loc.count()) {
          await loc.click().catch(() => {});
          await page.waitForTimeout(300);
        }
      }
      await page.waitForTimeout(700);
    }
    return false;
  }

  async sendMessage(text) {
    const page = this.page;
    if (!page) throw new Error('sendMessage: page not initialized');

    const input = page.locator(SELECTORS.input).first();
    await input.waitFor({ state: 'visible', timeout: 15_000 });
    await input.click();
    await page.keyboard.press('Meta+A').catch(async () => {
      await page.keyboard.press('Control+A').catch(() => {});
    });
    await page.keyboard.press('Backspace').catch(() => {});
    await page.keyboard.type(String(text), { delay: 30 });
    await page.waitForTimeout(200);

    const sendBtn = page.locator(SELECTORS.sendButton).first();
    await sendBtn.waitFor({ state: 'visible', timeout: 10_000 });
    const disabled = await sendBtn.evaluate((el) => el.hasAttribute('disabled')).catch(() => false);
    if (disabled) throw new Error('sendMessage: send button is disabled');
    await sendBtn.click();
    await page.waitForTimeout(700);
  }

  async _scrapeOpenedConversation(page, conversationMeta, conversationKey, accountName) {
    const chatPane = page.locator('[class^="box-container-"], [class*=" box-container-"]').first();
    await chatPane.waitFor({ state: 'visible', timeout: 12_000 });
    const paneBox = await chatPane.boundingBox().catch(() => null);
    const midX = paneBox ? paneBox.x + paneBox.width / 2 : 0;

    const detail = await page.evaluate(({ midXArg, maxMessages }) => {
      const pane =
        document.querySelector('[class^="box-container-"], [class*=" box-container-"]') ||
        document.querySelector('div[class*="chat-content"][aria-hidden="false"]');
      const bubblesAll = Array.from(
        document.querySelectorAll('[class^="box-item-message-"], [class*=" box-item-message-"]')
      );
      const bubbles = bubblesAll.slice(-Math.max(1, Number(maxMessages) || 30));
      const timeRegex = /^(\d{1,2}:\d{2}|昨天\s*\d{1,2}:\d{2}|\d{1,2}-\d{1,2}|\d{4}-\d{1,2}-\d{1,2})$/;
      const allTextNodes = Array.from((pane || document).querySelectorAll('div,span,p,time'));
      const timeMarkers = allTextNodes
        .map((el) => {
          const txt = (el.textContent || '').trim();
          if (!txt || !timeRegex.test(txt)) return null;
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) return null;
          const centerX = r.x + r.width / 2;
          const nearMiddle = Math.abs(centerX - midXArg) < 180;
          if (!nearMiddle) return null;
          return { text: txt, y: r.y };
        })
        .filter(Boolean)
        .sort((a, b) => a.y - b.y);

      const timeForBubbleY = (bubbleY) => {
        let picked = '';
        for (const t of timeMarkers) {
          if (t.y <= bubbleY + 6) picked = t.text;
          else break;
        }
        return picked;
      };

      return {
        bubbles: bubbles.map((el) => {
          const r = el.getBoundingClientRect();
          return {
            sender_type: r.x > midXArg ? 'agent' : 'customer',
            content: (el.textContent || '').trim() || '[图片/表情]',
            time: timeForBubbleY(r.y),
          };
        }),
      };
    }, { midXArg: midX, maxMessages: conversationMeta.maxMessagesPerConversation || 30 });

    const parts = this._parseConversationKey(conversationKey);
    const now = Date.now();
    const conversationTimeMs = this._normalizeTimeToUnix(conversationMeta.time || '', now);
    const messages = detail.bubbles.map((m) => ({
      conversation_key: conversationKey,
      user_id: parts.user_id || conversationMeta.nickname || accountName,
      user_nickname: conversationMeta.nickname || '',
      content: m.content,
      sender_type: m.sender_type,
      timestamp: this._normalizeTimeToUnix(m.time || conversationMeta.time || '', now),
      conversation_time_text: conversationMeta.time || '',
      conversation_time_ms: conversationTimeMs,
      time_text: m.time || '',
    }));

    return {
      ...conversationMeta,
      conversation_key: conversationKey,
      user_id: parts.user_id || '',
      conversation_id: parts.conversation_id || '',
      messages,
      latestMessage: messages[messages.length - 1] || null,
    };
  }

  async scanConversations(accountName, onConversation) {
    const cfg = {
      recentWindowMs: 3 * 24 * 60 * 60 * 1000, // 3 days
      redundancyTopN: 2,
      maxConversationsPerRun: 20,
      maxMessagesPerConversation: 30,
    };

    await this.loadState(accountName);
    const page = this.page;
    const conversationKeySet = new Set();

    page.on('request', (req) => {
      const payload = `${req.url()}\n${req.postData() || ''}`;
      for (const key of this._extractConversationKeys(payload)) conversationKeySet.add(key);
    });
    page.on('response', async (res) => {
      let text = '';
      try {
        text = await res.text();
      } catch {
        return;
      }
      const payload = `${res.url()}\n${text}`;
      for (const key of this._extractConversationKeys(payload)) conversationKeySet.add(key);
    });

    await page.goto(URLS.messages, { waitUntil: 'load', timeout: 30_000 });
    const listReady = await this._waitForConversationList(page, 25_000);
    if (!listReady) return { conversationCount: 0, processed: 0, failed: 0 };

    const processedKeys = new Set();
    const discoveredKeys = new Set();
    const failedKeys = new Set();
    let processed = 0;
    let failed = 0;
    let idleRounds = 0;

    const getVisibleRows = async () => {
      return page.evaluate((selectors) => {
        const rows = Array.from(document.querySelectorAll(selectors.conversationItem));
        const now = Date.now();
        let seq = 0;
        const out = [];
        for (const row of rows) {
          const rect = row.getBoundingClientRect();
          const style = window.getComputedStyle(row);
          const visible =
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.top < window.innerHeight &&
            style.display !== 'none' &&
            style.visibility !== 'hidden';
          if (!visible) continue;
          const nickname = row.querySelector(selectors.conversationName)?.textContent?.trim() || '';
          const time = row.querySelector(selectors.conversationTime)?.textContent?.trim() || '';
          const preview = row.querySelector('[class*="item-content"]')?.textContent?.trim() || '';
          const unreadText = row.querySelector(selectors.conversationUnread)?.textContent?.trim() || '';
          const unreadCount = Number.parseInt(unreadText, 10);
          if (!nickname) continue;
          const uniqueKey = `${nickname}|${time}|${preview}`;
          const marker = `scan_${now}_${seq++}`;
          row.setAttribute('data-scan-marker', marker);
          out.push({
            marker,
            nickname,
            time,
            preview,
            unreadText,
            unreadCount: Number.isFinite(unreadCount) ? unreadCount : 0,
            uniqueKey,
          });
        }
        return out;
      }, SELECTORS);
    };

    const scrollListDown = async () => {
      return page.evaluate(() => {
        const grid = document.querySelector('.ReactVirtualized__Grid.ReactVirtualized__List');
        if (!grid) return false;
        const before = grid.scrollTop;
        grid.scrollTop = before + 380;
        return grid.scrollTop !== before;
      });
    };

    for (let round = 0; round < 60; round++) {
      const visibleRows = await getVisibleRows();
      let candidateRows = visibleRows;

      const cutoff = Date.now() - cfg.recentWindowMs;
      candidateRows = visibleRows.filter((r, idx) => {
        if (idx < cfg.redundancyTopN) return true; // redundancy
        const ts = this._tryNormalizeListTimeToUnix(r.time);
        if (ts === null) return false;
        return ts >= cutoff;
      });
      // Fallback: if time window produced none in viewport, still sample first row.
      if (!candidateRows.length && visibleRows.length) {
        candidateRows = [visibleRows[0]];
      }
      let progressedThisRound = false;

      for (const rowMeta of candidateRows) {
        if (processed >= cfg.maxConversationsPerRun) break;
        discoveredKeys.add(rowMeta.uniqueKey);
        if (processedKeys.has(rowMeta.uniqueKey) || failedKeys.has(rowMeta.uniqueKey)) continue;

        const row = page.locator(`${SELECTORS.conversationItem}[data-scan-marker="${rowMeta.marker}"]`).first();
        try {
          await row.scrollIntoViewIfNeeded().catch(() => {});
          await row.click({ timeout: 8_000 });
          await page.waitForTimeout(2200);
          const conversationKey = Array.from(conversationKeySet).at(-1) || '';
          const convo = await this._scrapeOpenedConversation(
            page,
            { ...rowMeta, maxMessagesPerConversation: cfg.maxMessagesPerConversation },
            conversationKey,
            accountName
          );
          processed++;
          processedKeys.add(rowMeta.uniqueKey);
          progressedThisRound = true;
          if (onConversation) await onConversation(convo);
        } catch (err) {
          failed++;
          failedKeys.add(rowMeta.uniqueKey);
          this.logger.error({ err, nickname: rowMeta.nickname }, 'Failed to click or scrape conversation');
          await this.captureScreenshot(`scan_fail_${rowMeta.nickname || 'unknown'}`).catch(() => {});
        }
      }

      const scrolled = await scrollListDown().catch(() => false);
      if (!progressedThisRound && !scrolled) idleRounds++;
      else idleRounds = 0;
      if (idleRounds >= 3 || processed >= cfg.maxConversationsPerRun) break;
      await page.waitForTimeout(450);
    }

    return { conversationCount: discoveredKeys.size, processed, failed };
  }

  async getLatestConversationDetail(accountName) {
    await this.loadState(accountName);
    const page = this.page;

    await page.goto(URLS.messages, { waitUntil: 'load', timeout: 30_000 });
    const listReady = await this._waitForConversationList(page, 25000);
    if (!listReady) {
      await this.close();
      return {
        conversationCount: 0,
        latestConversationName: '',
        messageCount: 0,
        lastMessage: null,
        secondLastMessage: null,
      };
    }

    const listSummary = await page.evaluate((selectors) => {
      const rows = Array.from(document.querySelectorAll(selectors.conversationItem))
        .map((row) => ({
          name: row.querySelector(selectors.conversationName)?.textContent?.trim() || '',
          time: row.querySelector(selectors.conversationTime)?.textContent?.trim() || '',
          preview: row.querySelector('[class*="item-content"]')?.textContent?.trim() || '',
        }))
        .filter((r) => r.name);

      const seen = new Set();
      const uniqueRows = [];
      for (const r of rows) {
        const key = `${r.name}|${r.time}|${r.preview}`;
        if (!seen.has(key)) {
          seen.add(key);
          uniqueRows.push(r);
        }
      }
      return {
        conversationCount: uniqueRows.length,
        latestConversation: uniqueRows[0] || null,
      };
    }, SELECTORS);

    const latestItem = page.locator(SELECTORS.conversationItem).first();
    await latestItem.click({ timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(3000);

    const detail = await page.evaluate(() => {
      const pane =
        document.querySelector('[class^="box-container-"], [class*=" box-container-"]') ||
        document.querySelector('div[class*="chat-content"][aria-hidden="false"]');

      const paneRect = pane ? pane.getBoundingClientRect() : null;
      const midX = paneRect ? paneRect.x + paneRect.width / 2 : 0;

      const bubbles = Array.from(
        document.querySelectorAll('[class^="box-item-message-"], [class*=" box-item-message-"]')
      );

      const timeRegex = /^(\d{1,2}:\d{2}|昨天\s*\d{1,2}:\d{2}|\d{1,2}-\d{1,2}|\d{4}-\d{1,2}-\d{1,2})$/;

      // Timestamp labels are typically centered in chat area (as shown in screenshot).
      const allTextNodes = Array.from((pane || document).querySelectorAll('div,span,p,time'));
      const timeMarkers = allTextNodes
        .map((el) => {
          const txt = (el.textContent || '').trim();
          if (!txt || !timeRegex.test(txt)) return null;
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) return null;
          const centerX = r.x + r.width / 2;
          const nearMiddle = Math.abs(centerX - midX) < Math.max(120, (paneRect?.width || 0) * 0.18);
          if (!nearMiddle) return null;
          return {
            text: txt,
            y: r.y,
            x: r.x,
            centerX,
          };
        })
        .filter(Boolean)
        .sort((a, b) => a.y - b.y);

      const timeForBubbleY = (bubbleY) => {
        // Pick latest centered time marker above this bubble.
        let picked = '';
        for (const t of timeMarkers) {
          if (t.y <= bubbleY + 6) picked = t.text;
          else break;
        }
        return picked;
      };

      const messages = bubbles.map((el) => {
        const r = el.getBoundingClientRect();
        return {
          sender: r.x > midX ? 'agent' : 'customer',
          content: (el.textContent || '').trim() || '[图片/表情]',
          time: timeForBubbleY(r.y),
        };
      });

      return {
        messageCount: messages.length,
        lastMessage: messages[messages.length - 1] || null,
        secondLastMessage: messages[messages.length - 2] || null,
      };
    });

    await this.close();
    return {
      conversationCount: listSummary.conversationCount,
      latestConversationName: listSummary.latestConversation?.name || '',
      latestConversationTime: listSummary.latestConversation?.time || '',
      messageCount: detail.messageCount,
      lastMessage: detail.lastMessage,
      secondLastMessage: detail.secondLastMessage,
    };
  }
}

module.exports = DouyinDriver;
