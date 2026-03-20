'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const dotenv = require('dotenv');

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  const v = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(v)) return false;
  return defaultValue;
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

class ConfigService {
  static _instance = null;

  static get instance() {
    if (!ConfigService._instance) ConfigService._instance = new ConfigService();
    return ConfigService._instance;
  }

  constructor() {
    this._loaded = false;
    this._projectRoot = path.join(__dirname, '..', '..');
    this._paths = {
      projectRoot: this._projectRoot,
      authDir: path.join(__dirname, '..', '..', 'auth'),
      logsDir: path.join(__dirname, '..', '..', 'logs'),
      debugDir: path.join(__dirname, '..', '..', 'debug'),
      debugScreenshotsDir: path.join(__dirname, '..', '..', 'debug', 'screenshots'),
    };
  }

  init() {
    if (this._loaded) return this;

    // Load environment variables from .env in project root (if present)
    dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });

    this._autoFixPlaywrightBrowsersPath();
    this._ensureDirectories();

    this._loaded = true;
    return this;
  }

  _autoFixPlaywrightBrowsersPath() {
    const platform = os.platform(); // 'darwin' | 'linux' | 'win32'
    if (platform !== 'darwin') return; // Linux/Windows: leave defaults

    const desired = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
    const current = process.env.PLAYWRIGHT_BROWSERS_PATH;

    // Auto-fix only when unset, pointing to Cursor sandbox cache, or non-existent.
    const shouldFix =
      !current ||
      String(current).includes('cursor-sandbox-cache') ||
      !fs.existsSync(current);

    if (shouldFix) {
      process.env.PLAYWRIGHT_BROWSERS_PATH = desired;
    }
  }

  _ensureDirectories() {
    ensureDir(this._paths.authDir);
    ensureDir(this._paths.logsDir);
    ensureDir(this._paths.debugScreenshotsDir);
  }

  get logLevel() {
    return process.env.LOG_LEVEL || 'info';
  }

  get checkIntervalMs() {
    const raw = process.env.CHECK_INTERVAL;
    const n = raw === undefined ? NaN : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 300000;
  }

  get botSecret() {
    return process.env.BOT_SECRET || '';
  }

  get headless() {
    return parseBool(process.env.HEADLESS_MODE, false);
  }

  get paths() {
    return { ...this._paths };
  }
}

module.exports = ConfigService;

