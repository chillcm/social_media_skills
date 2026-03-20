'use strict';

const fs = require('fs');
const path = require('path');
const ConfigService = require('./services/ConfigService');

// Ensure env + path fixes are applied before Playwright loads.
ConfigService.instance.init();

const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth');

const TARGET_URL = 'https://creator.douyin.com/creator-micro/data/following/chat';
const ACCOUNT_NAME = 'my_account';

const PROJECT_ROOT = path.join(__dirname, '..');
const USER_DATA_DIR = path.join(PROJECT_ROOT, 'user_data', ACCOUNT_NAME);
const DEBUG_DIR = path.join(PROJECT_ROOT, 'debug');
const CHAT_DETAIL_HTML_OUT = path.join(DEBUG_DIR, 'chat_detail.html');
const CHAT_DETAIL_VIEW_OUT = path.join(DEBUG_DIR, 'chat_detail_view.png');
const API_RESPONSE_OUT = path.join(DEBUG_DIR, 'api_response.json');

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

async function waitBestEffort(page, selectors, timeout = 20000) {
  for (const selector of selectors) {
    try {
      const loc = page.locator(selector).first();
      await loc.waitFor({ state: 'visible', timeout });
      return selector;
    } catch {
      // try next selector
    }
  }
  return null;
}

function isTargetApi(url) {
  return /chat|message|following/i.test(url);
}

function extractConversationHintsFromText(text) {
  const hints = [];
  if (!text) return hints;
  const patterns = [
    /\d+:\d+:\d+:\d+/g, // common IM conversation key
    /\b\d{8,20}\b/g,    // uid / message ids
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (!m) continue;
    for (const v of m.slice(0, 20)) hints.push(v);
  }
  return Array.from(new Set(hints)).slice(0, 40);
}

function collectIdPaths(obj, basePath = '$', out = []) {
  if (obj === null || obj === undefined) return out;
  if (typeof obj !== 'object') return out;

  if (Array.isArray(obj)) {
    const limit = Math.min(obj.length, 10);
    for (let i = 0; i < limit; i++) collectIdPaths(obj[i], `${basePath}[${i}]`, out);
    return out;
  }

  for (const [k, v] of Object.entries(obj)) {
    const p = `${basePath}.${k}`;
    if (/conversation|conv|session|thread|user|uid|sec_uid|im_user|to_uid|from_uid|talker|id/i.test(k)) {
      if (typeof v !== 'object') out.push({ path: p, value: v });
    }
    collectIdPaths(v, p, out);
  }
  return out;
}

async function pickChatDetailRoot(page) {
  const candidates = [
    '[class*="single-container"]',
    '[class*="chat-container"]',
    'div[class*="chat-content"][aria-hidden="false"]',
    'div[class*="chat-content"]:not([aria-hidden="true"])',
    'div[class*="chat-content"]',
  ];
  for (const sel of candidates) {
    const loc = page.locator(sel);
    const count = await loc.count();
    if (!count) continue;
    // Pick the widest visible candidate; right chat pane is typically much wider than left list.
    let bestIdx = 0;
    let bestWidth = 0;
    for (let i = 0; i < Math.min(count, 10); i++) {
      const box = await loc.nth(i).boundingBox().catch(() => null);
      const width = box?.width || 0;
      if (width > bestWidth) {
        bestWidth = width;
        bestIdx = i;
      }
    }
    if (bestWidth > 0) return { selector: sel, locator: loc.nth(bestIdx) };
  }
  return { selector: 'body', locator: page.locator('body') };
}

async function pickBubbleSelector(detailRoot) {
  const candidates = [
    '[class*="box-item-message"]',
    '[class*="message-item"]',
    '[class*="msg-item"]',
    '[class*="chat-message"]',
    '[class*="message"]',
  ];
  for (const sel of candidates) {
    const count = await detailRoot.locator(sel).count();
    if (count > 0) return sel;
  }
  return null;
}

async function main() {
  ensureDir(DEBUG_DIR);
  ensureDir(USER_DATA_DIR);

  chromium.use(stealth());

  let context;
  try {
    context = await chromium.launchPersistentContext(USER_DATA_DIR, {
      headless: false,
      viewport: { width: 2560, height: 1600 },
      deviceScaleFactor: 2,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-dev-shm-usage',
      ],
    });

    const page = context.pages()[0] || await context.newPage();
    const apiRecords = [];

    page.on('request', (request) => {
      const url = request.url();
      if (!isTargetApi(url)) return;
      const postData = request.postData() || '';
      apiRecords.push({
        type: 'request',
        time: new Date().toISOString(),
        url,
        method: request.method(),
        resourceType: request.resourceType(),
        postDataSnippet: postData ? postData.slice(0, 2000) : undefined,
        postDataHints: postData ? extractConversationHintsFromText(postData) : undefined,
      });
    });

    page.on('response', async (response) => {
      const url = response.url();
      if (!isTargetApi(url)) return;
      const record = {
        type: 'response',
        time: new Date().toISOString(),
        url,
        status: response.status(),
        ok: response.ok(),
      };
      try {
        const contentType = (response.headers()['content-type'] || '').toLowerCase();
        if (contentType.includes('application/json')) {
          const json = await response.json();
          record.json = json;
          record.idHints = collectIdPaths(json).slice(0, 60);
        } else {
          const text = await response.text();
          record.textSnippet = text.slice(0, 2000);
          const binaryHints = extractConversationHintsFromText(text);
          if (binaryHints.length) record.binaryHints = binaryHints;
        }
      } catch (err) {
        record.parseError = err.message;
      }
      apiRecords.push(record);
    });

    await page.goto(TARGET_URL, { waitUntil: 'load', timeout: 45000 });

    // Try to switch to "群消息" first (often opens full chat detail UI).
    const tabCandidates = ['群消息', '朋友私信', '陌生人私信'];
    for (const tab of tabCandidates) {
      const tabLoc = page.locator(`text=${tab}`).first();
      if (await tabLoc.count()) {
        await tabLoc.click().catch(() => {});
        await page.waitForTimeout(600);
      }
    }

    // 1) Interaction strategy: click the first conversation item.
    const listSelector = await waitBestEffort(page, [
      'li.semi-list-item',
      'div[class*="chat-content"] li',
      '[class*="conversation"] li',
      '[class*="session"] li',
    ]);

    const conversationItemSelectors = [
      'li.semi-list-item',
      'div[class*="chat-content"][aria-hidden="false"] li.semi-list-item',
      'div[class*="chat-content"] li[role="list-item"]',
    ];
    let clickedSelector = null;
    for (const sel of conversationItemSelectors) {
      const firstItem = page.locator(sel).first();
      if (await firstItem.count()) {
        await firstItem.click({ timeout: 8000 }).catch(() => {});
        await firstItem.dblclick({ timeout: 8000 }).catch(() => {});
        const nameInItem = firstItem.locator('[class*="item-header-name"], span').first();
        if (await nameInItem.count()) {
          await nameInItem.click({ timeout: 5000 }).catch(() => {});
          await nameInItem.dblclick({ timeout: 5000 }).catch(() => {});
        }
        clickedSelector = sel;
        break;
      }
    }

    // Wait 3s to let right pane fully render.
    await page.waitForTimeout(3000);

    const detailSelector = await waitBestEffort(page, [
      'textarea',
      '[contenteditable="true"]',
      'button:has-text("发送")',
      '[class*="message"]',
      '[class*="box-item-message"]',
    ]);

    // 3) Deep DOM analysis on right pane.
    const { selector: chatRootSelector, locator: chatRoot } = await pickChatDetailRoot(page);
    const chatRootHandle = await chatRoot.first().elementHandle();
    const chatRootBox = chatRootHandle ? await chatRootHandle.boundingBox() : null;

    const bubbleSelector = await pickBubbleSelector(chatRoot);
    const bubbleLocator = bubbleSelector ? chatRoot.locator(bubbleSelector) : null;
    const bubbleCount = bubbleLocator ? await bubbleLocator.count() : 0;

    const bubbleAnalysis = [];
    const maxBubbles = Math.min(bubbleCount, 50);
    const paneMidX = chatRootBox ? chatRootBox.x + chatRootBox.width / 2 : null;
    for (let i = 0; i < maxBubbles; i++) {
      const b = bubbleLocator.nth(i);
      const h = await b.elementHandle();
      const box = h ? await h.boundingBox() : null;
      const cls = await b.evaluate((el) => el.className || '').catch(() => '');
      const text = await b.evaluate((el) => (el.textContent || '').trim().slice(0, 120)).catch(() => '');
      if (!box || paneMidX === null) continue;
      bubbleAnalysis.push({
        index: i,
        className: cls,
        text,
        box,
        roleByX: box.x > paneMidX ? 'agent' : 'customer',
      });
    }

    const chatDetailHtml = await chatRoot.innerHTML().catch(() => '');
    fs.writeFileSync(CHAT_DETAIL_HTML_OUT, chatDetailHtml, 'utf8');

    // 4) Visual confirmation: screenshot focused on chat detail area.
    await chatRoot.screenshot({
      path: CHAT_DETAIL_VIEW_OUT,
      type: 'png',
      animations: 'disabled',
      scale: 'device',
      timeout: 20000,
    });

    // Save network sniffing output (JSON APIs with id hints).
    fs.writeFileSync(API_RESPONSE_OUT, JSON.stringify(apiRecords, null, 2), 'utf8');

    // Derive likely real-id fields from captured JSON responses.
    const idHints = [];
    for (const rec of apiRecords) {
      if (rec.type !== 'response' || !rec.json) continue;
      if (Array.isArray(rec.idHints)) {
        for (const h of rec.idHints) {
          idHints.push({ url: rec.url, path: h.path, value: h.value });
        }
      }
    }
    for (const rec of apiRecords) {
      if (rec.type !== 'response' || !Array.isArray(rec.binaryHints)) continue;
      for (const v of rec.binaryHints) {
        idHints.push({ url: rec.url, path: 'binary-hint', value: v });
      }
    }

    console.log('\n=== Explore Creator Result ===');
    console.log(`URL: ${page.url()}`);
    console.log(`Title: ${await page.title()}`);
    console.log(`List loaded selector: ${listSelector || 'not-matched'}`);
    console.log(`Clicked conversation selector: ${clickedSelector || 'not-clicked'}`);
    console.log(`Detail loaded selector: ${detailSelector || 'not-matched'}`);
    console.log(`Chat root selector: ${chatRootSelector}`);
    console.log(`Bubble selector: ${bubbleSelector || 'not-found'}`);
    console.log(`Bubble count: ${bubbleCount}`);
    console.log('\n[Bubble Role Sample By X]');
    console.log(bubbleAnalysis.slice(0, 10));
    console.log('\n[Likely ID Fields From API JSON]');
    console.log(idHints.slice(0, 30));
    console.log(`\nSaved API logs to: ${API_RESPONSE_OUT}`);
    console.log(`Saved right-pane HTML to: ${CHAT_DETAIL_HTML_OUT}`);
    console.log(`Saved right-pane screenshot to: ${CHAT_DETAIL_VIEW_OUT}`);
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('[explore_creator] failed:', err);
  process.exit(1);
});

