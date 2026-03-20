'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');
const ConfigService = require('../services/ConfigService');
const Logger = require('../services/Logger');

// Ensure env + paths are initialized BEFORE Playwright loads
ConfigService.instance.init();

const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth');

// 每个账号独立的 Chrome user-data 目录，继承完整缓存 / Cookie / IndexedDB
const USER_DATA_ROOT = path.resolve(__dirname, '../../user_data');
const DEBUG_SCREENSHOTS_DIR = path.join(__dirname, '..', '..', 'debug', 'screenshots');

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function timestampForFilename(d = new Date()) {
  // YYYYMMDD_HHMMSS_mmm (safe on Windows too)
  return [
    d.getFullYear(),
    pad2(d.getMonth() + 1),
    pad2(d.getDate()),
    '_',
    pad2(d.getHours()),
    pad2(d.getMinutes()),
    pad2(d.getSeconds()),
    '_',
    String(d.getMilliseconds()).padStart(3, '0'),
  ].join('');
}

function sanitizeForFilename(name) {
  return String(name || 'task')
    .trim()
    .replace(/[^\w.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'task';
}

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  const v = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(v)) return false;
  return defaultValue;
}

function randInt(min, max) {
  const a = Math.ceil(min);
  const b = Math.floor(max);
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

class BaseDriver {
  constructor() {
    if (new.target === BaseDriver) {
      throw new Error('BaseDriver is abstract and cannot be instantiated directly');
    }
    // launchPersistentContext 直接返回 BrowserContext，没有独立的 Browser 对象
    this.context = null;
    this.page = null;
    this._browserPid = null;
    this.logger = Logger.instance.child({ module: 'BaseDriver' });
  }

  /**
   * 以持久化上下文启动浏览器。
   * user_data/<accountName> 作为 Chrome profile 目录，所有缓存、
   * Cookie、IndexedDB、localStorage 均自动持久化到磁盘。
   *
   * @param {string} accountName
   * @param {import('playwright').BrowserContextOptions} options
   * @returns {Promise<import('playwright').Page>}
   */
  async launch(accountName, options = {}) {
    const userDataDir = path.join(USER_DATA_ROOT, accountName);
    fs.mkdirSync(userDataDir, { recursive: true });

    try {
      ensureDir(DEBUG_SCREENSHOTS_DIR);

      // playwright-stealth (this repo's dependency) is a placeholder package.
      // For now we rely on playwright-extra + puppeteer stealth plugin.
      chromium.use(stealth());

      this.context = await chromium.launchPersistentContext(userDataDir, {
        headless: parseBool(process.env.HEADLESS_MODE, false),
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-dev-shm-usage',
        ],
        ...options,
      });

      const browser = this.context.browser?.();
      const proc = browser?.process?.();
      this._browserPid = proc?.pid ?? null;

      // 持久化上下文启动时可能已有空白页，优先复用
      this.page = this.context.pages()[0] ?? await this.context.newPage();
      this.logger.info({ accountName, userDataDir, browserPid: this._browserPid }, 'Persistent context launched');
      return this.page;
    } catch (err) {
      await this._captureOnError('launch', err);
      await this.cleanup().catch(() => {});
      throw err;
    }
  }

  /**
   * 加载账号 session（持久化模式下即重新启动该账号的 profile）。
   * 等价于 launch()，保留此方法以兼容子类调用习惯。
   *
   * @param {string} accountName
   */
  async loadState(accountName) {
    return this.launch(accountName);
  }

  /**
   * 持久化模式下 session 由 Chrome profile 自动保存，无需手动导出。
   * 保留此方法避免子类报错，调用时仅打印提示。
   *
   * @param {string} accountName
   */
  async saveState(accountName) {
    const userDataDir = path.join(USER_DATA_ROOT, accountName);
    this.logger.info({ accountName, userDataDir }, 'State is auto-persisted');
  }

  /**
   * 保存当前页面截图到 debug/screenshots/
   * @param {string} taskName
   * @returns {Promise<string|null>} absolute screenshot path if created
   */
  async captureScreenshot(taskName) {
    try {
      ensureDir(DEBUG_SCREENSHOTS_DIR);
      if (!this.page) return null;
      const ts = timestampForFilename();
      const safeTask = sanitizeForFilename(taskName);
      const filename = `${ts}_${safeTask}.png`;
      const outPath = path.join(DEBUG_SCREENSHOTS_DIR, filename);
      await this.page.screenshot({
        path: outPath,
        fullPage: false,
        animations: 'disabled',
        timeout: 10_000,
      });
      return outPath;
    } catch {
      return null;
    }
  }

  async _captureOnError(taskName, err) {
    const out = await this.captureScreenshot(`error_${taskName}`);
    if (out) {
      const msg = err?.message ? ` (${err.message})` : '';
      this.logger.warn({ screenshot: out }, `Screenshot captured${msg}`);
    }
  }

  /**
   * 随机延迟 1-3 秒，模拟人工操作节奏
   * @returns {Promise<void>}
   */
  async randomDelay() {
    const ms = Math.floor(Math.random() * 2000) + 1000;
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 更接近人类的点击：移动鼠标 + 小延迟 + 点击
   * @param {string} selector
   * @param {{timeout?: number}} opts
   */
  async humanClick(selector, opts = {}) {
    const task = `humanClick_${selector}`;
    try {
      if (!this.page) throw new Error('Page not initialized');
      const timeout = opts.timeout ?? 15_000;
      const loc = this.page.locator(selector).first();
      await loc.waitFor({ state: 'visible', timeout });
      const box = await loc.boundingBox();
      if (box) {
        const x = box.x + box.width * (0.3 + Math.random() * 0.4);
        const y = box.y + box.height * (0.3 + Math.random() * 0.4);
        await this.page.mouse.move(x, y, { steps: randInt(8, 18) });
      }
      await this.randomDelay();
      await loc.click({ timeout, delay: randInt(30, 120) });
      await this.randomDelay();
    } catch (err) {
      await this._captureOnError(task, err);
      throw err;
    }
  }

  /**
   * 随机滚动页面，模拟浏览行为
   * @param {{minSteps?: number, maxSteps?: number}} opts
   */
  async randomScroll(opts = {}) {
    const task = 'randomScroll';
    try {
      if (!this.page) throw new Error('Page not initialized');
      const steps = randInt(opts.minSteps ?? 2, opts.maxSteps ?? 6);
      for (let i = 0; i < steps; i++) {
        const deltaY = randInt(200, 900) * (Math.random() < 0.2 ? -1 : 1);
        await this.page.mouse.wheel(0, deltaY);
        await new Promise((r) => setTimeout(r, randInt(250, 900)));
      }
    } catch (err) {
      await this._captureOnError(task, err);
      throw err;
    }
  }

  /**
   * 模拟人类逐字输入
   * @param {string} selector
   * @param {string} text
   * @param {{timeout?: number, clear?: boolean}} opts
   */
  async simulateTyping(selector, text, opts = {}) {
    const task = `simulateTyping_${selector}`;
    try {
      if (!this.page) throw new Error('Page not initialized');
      const timeout = opts.timeout ?? 15_000;
      const clear = opts.clear ?? true;
      const loc = this.page.locator(selector).first();
      await loc.waitFor({ state: 'visible', timeout });
      await loc.click({ timeout, delay: randInt(20, 90) });
      if (clear) {
        await this.page.keyboard.press(os.platform() === 'darwin' ? 'Meta+A' : 'Control+A');
        await this.page.keyboard.press('Backspace');
      }
      for (const ch of String(text)) {
        await this.page.keyboard.type(ch, { delay: randInt(35, 140) });
        if (Math.random() < 0.05) await new Promise((r) => setTimeout(r, randInt(120, 350)));
      }
      await this.randomDelay();
    } catch (err) {
      await this._captureOnError(task, err);
      throw err;
    }
  }

  /**
   * 关闭浏览器上下文（数据已实时写入磁盘，无需额外保存）
   */
  async close() {
    await this.cleanup();
  }

  /**
   * 强力清理：关闭 context，并尽力杀掉残留浏览器进程（低内存环境关键）
   */
  async cleanup() {
    const task = 'cleanup';
    try {
      if (this.context) {
        await this.context.close().catch(() => {});
      }
    } catch (err) {
      await this._captureOnError(task, err);
    } finally {
      this.context = null;
      this.page = null;
    }

    // Try to kill leftover browser process if still alive
    const pid = this._browserPid;
    this._browserPid = null;
    if (!pid) return;

    try {
      // Check if process exists
      process.kill(pid, 0);
    } catch {
      return; // already gone
    }

    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch {
      // Best-effort; ignore
    }
  }
}

module.exports = BaseDriver;
