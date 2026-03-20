'use strict';

/**
 * Serial Queue task scheduler:
 * - Ensures only ONE task runs at a time (e.g. only one browser instance).
 * - Supports periodic enqueue for scan loops.
 */

class TaskScheduler {
  /**
   * @param {{logger?: Console, intervalMs?: number}} opts
   */
  constructor(opts = {}) {
    const Logger = require('./Logger');
    this.logger = opts.logger || Logger.instance;
    this.intervalMs = Number.isFinite(Number(opts.intervalMs)) ? Number(opts.intervalMs) : 5000;

    this._queue = [];
    this._running = false;
    this._timer = null;
    this._periodic = null; // {taskName, taskFunction}
  }

  /**
   * Enqueue a task for serial execution.
   * @template T
   * @param {string} taskName
   * @param {() => Promise<T>} taskFunction
   * @returns {Promise<T>}
   */
  enqueue(taskName, taskFunction) {
    return new Promise((resolve, reject) => {
      this._queue.push({ taskName, taskFunction, resolve, reject, enqueuedAt: Date.now() });
      this._drain().catch((err) => this.logger.error('[TaskScheduler] drain error', err));
    });
  }

  /**
   * Set the periodic task that will be enqueued every interval.
   * @param {string} taskName
   * @param {() => Promise<any>} taskFunction
   */
  setPeriodicTask(taskName, taskFunction) {
    this._periodic = { taskName, taskFunction };
  }

  /**
   * Start periodic enqueue loop.
   */
  start() {
    if (this._timer) return;

    this._timer = setInterval(() => {
      if (!this._periodic) return;
      const { taskName, taskFunction } = this._periodic;
      this.enqueue(taskName, taskFunction).catch((err) => {
        this.logger.error(`[TaskScheduler] periodic task failed: ${taskName}`, err);
      });
    }, this.intervalMs);

    // Don't keep process alive just because of the interval
    if (typeof this._timer.unref === 'function') this._timer.unref();

    this.logger.info({ intervalMs: this.intervalMs }, '[TaskScheduler] started');
  }

  /**
   * Stop periodic loop.
   */
  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this.logger.info('[TaskScheduler] stopped');
  }

  /**
   * @private
   */
  async _drain() {
    if (this._running) return;
    this._running = true;

    try {
      while (this._queue.length) {
        const job = this._queue.shift();
        const startedAt = Date.now();
        this.logger.info(
          { taskName: job.taskName, queuedMs: startedAt - job.enqueuedAt },
          '[TaskScheduler] -> start'
        );

        try {
          const result = await job.taskFunction();
          job.resolve(result);
          this.logger.info({ taskName: job.taskName, durationMs: Date.now() - startedAt }, '[TaskScheduler] <- done');
        } catch (err) {
          job.reject(err);
          this.logger.error(
            { taskName: job.taskName, durationMs: Date.now() - startedAt, err },
            '[TaskScheduler] <- fail'
          );
        }
      }
    } finally {
      this._running = false;
    }
  }
}

module.exports = TaskScheduler;

