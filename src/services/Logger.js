'use strict';

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const ConfigService = require('./ConfigService');

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

class Logger {
  static _instance = null;

  static get instance() {
    if (!Logger._instance) Logger._instance = new Logger();
    return Logger._instance;
  }

  constructor() {
    const config = ConfigService.instance.init();

    const logsDir = path.join(__dirname, '..', '..', 'logs');
    ensureDir(logsDir);
    const logFilePath = path.join(logsDir, 'app.log');

    const isProd = (process.env.NODE_ENV || '').toLowerCase() === 'production';

    const streams = [];

    if (isProd) {
      streams.push({ stream: process.stdout });
    } else {
      // Dev console: pretty + colors
      const pretty = pino.transport({
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:standard',
          ignore: 'pid,hostname',
        },
      });
      streams.push({ stream: pretty });
    }

    // File output: always on (production audit / debugging)
    const fileDest = pino.destination({ dest: logFilePath, sync: false });
    streams.push({ stream: fileDest });

    this._logger = pino(
      {
        level: config.logLevel || 'info',
        base: undefined,
      },
      pino.multistream(streams)
    );
  }

  child(bindings) {
    return this._logger.child(bindings);
  }

  debug(...args) {
    return this._logger.debug(...args);
  }

  info(...args) {
    return this._logger.info(...args);
  }

  warn(...args) {
    return this._logger.warn(...args);
  }

  error(...args) {
    return this._logger.error(...args);
  }
}

module.exports = Logger;

