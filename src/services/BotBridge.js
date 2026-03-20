'use strict';

const WebSocket = require('ws');

/**
 * BotBridge (Enterprise WeChat) - Long-connection client skeleton.
 *
 * This is intentionally a skeleton:
 * - Connection URL/auth will vary by your Enterprise WeChat gateway design.
 * - Provides heartbeat + onMessage handler registration.
 */
class BotBridge {
  /**
   * @param {{
   *  url?: string,
   *  token?: string,
   *  logger?: Console,
   *  heartbeatIntervalMs?: number,
   * }} opts
   */
  constructor(opts = {}) {
    this.url = opts.url || process.env.WECHAT_WS_URL || '';
    this.token = opts.token || process.env.BOT_SECRET || '';
    this.logger = opts.logger || console;
    this.heartbeatIntervalMs = Number.isFinite(Number(opts.heartbeatIntervalMs))
      ? Number(opts.heartbeatIntervalMs)
      : 15000;

    this._ws = null;
    this._heartbeatTimer = null;
    this._lastPongAt = 0;
    this._messageHandlers = new Set();
    this._connectedOnce = false;
  }

  /**
   * Register a message handler for incoming commands.
   * @param {(msg: any) => void | Promise<void>} handler
   * @returns {() => void} unsubscribe
   */
  onMessage(handler) {
    this._messageHandlers.add(handler);
    return () => this._messageHandlers.delete(handler);
  }

  /**
   * Connect (or reconnect) the websocket.
   */
  connect() {
    if (!this.url) {
      this.logger.warn('[BotBridge] WECHAT_WS_URL not set; bridge is disabled.');
      return;
    }

    this.disconnect();

    const headers = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;

    this.logger.log(`[BotBridge] connecting: ${this.url}`);
    this._ws = new WebSocket(this.url, { headers });

    this._ws.on('open', () => {
      this._connectedOnce = true;
      this._lastPongAt = Date.now();
      this.logger.log('[BotBridge] connected');
      this.heartbeat();
    });

    this._ws.on('pong', () => {
      this._lastPongAt = Date.now();
    });

    this._ws.on('message', async (data) => {
      const raw = data?.toString?.() ?? String(data);
      let msg = raw;
      try {
        msg = JSON.parse(raw);
      } catch {
        // leave as string
      }

      for (const handler of this._messageHandlers) {
        try {
          // don't await sequentially if handler is slow; but keep simple skeleton
          await handler(msg);
        } catch (err) {
          this.logger.error('[BotBridge] onMessage handler error', err);
        }
      }
    });

    this._ws.on('close', (code, reason) => {
      this.logger.warn(`[BotBridge] closed (code=${code}) ${reason ? reason.toString() : ''}`.trim());
      this._stopHeartbeat();
      this._ws = null;

      // Simple reconnect strategy (skeleton): try again in 3s
      setTimeout(() => this.connect(), 3000).unref?.();
    });

    this._ws.on('error', (err) => {
      this.logger.error('[BotBridge] socket error', err);
    });
  }

  /**
   * Heartbeat monitor:
   * - sends ping periodically
   * - if pong is stale, terminates socket to trigger reconnect
   */
  heartbeat() {
    if (!this._ws) return;
    this._stopHeartbeat();

    this._heartbeatTimer = setInterval(() => {
      const ws = this._ws;
      if (!ws) return;

      const now = Date.now();
      const staleForMs = now - (this._lastPongAt || 0);

      if (staleForMs > this.heartbeatIntervalMs * 2) {
        this.logger.warn(`[BotBridge] heartbeat stale (${staleForMs}ms). terminating...`);
        try { ws.terminate(); } catch {}
        return;
      }

      try {
        ws.ping();
      } catch (err) {
        this.logger.warn('[BotBridge] ping failed', err);
      }
    }, this.heartbeatIntervalMs);

    if (typeof this._heartbeatTimer.unref === 'function') this._heartbeatTimer.unref();
  }

  /**
   * Send message to server (optional convenience).
   * @param {any} payload
   */
  send(payload) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return false;
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this._ws.send(data);
    return true;
  }

  disconnect() {
    this._stopHeartbeat();
    if (this._ws) {
      try { this._ws.close(); } catch {}
      try { this._ws.terminate(); } catch {}
    }
    this._ws = null;
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = null;
  }
}

module.exports = BotBridge;

