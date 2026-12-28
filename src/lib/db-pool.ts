import pg from "pg";
import { logger } from "./logger.js";

/** Waits between tries: about 7 seconds in all. */
const RETRY_DELAYS_MS = [500, 1000, 2000, 4000];

const RETRYABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  // Postgres is up but still starting.
  "57P03",
]);

function isRetryable(err: unknown) {
  if (!(err instanceof Error)) return false;
  const { code } = err as { code?: unknown };
  return (typeof code === "string" && RETRYABLE_CODES.has(code)) || err.message === "Connection terminated unexpectedly";
}

type ConnectCallback = Parameters<pg.Pool["connect"]>[0];

/**
 * A pool that tries again when the database can't be reached for a moment (it is
 * restarting or waking up, or the network blinked). Idle connections are closed after
 * a few seconds, so the hourly jobs nearly always open a new one. Only opening the
 * connection is retried, before any query is sent: nothing can run twice.
 */
export class RetryingPool extends pg.Pool {
  readonly #delays: readonly number[];

  constructor(options: pg.PoolConfig, delays: readonly number[] = RETRY_DELAYS_MS) {
    super(options);
    this.#delays = delays;
  }

  override connect(): Promise<pg.PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<pg.PoolClient> | void {
    const connecting = this.#connectWithRetry();
    if (!callback) return connecting;
    // nextTick: an error thrown by the callback must not turn into a rejected promise here.
    connecting.then(
      (client) => process.nextTick(callback, undefined, client, client.release.bind(client)),
      (err: Error) => process.nextTick(callback, err, undefined, () => {}),
    );
  }

  async #connectWithRetry() {
    for (let attempt = 0; ; attempt++) {
      try {
        return await super.connect();
      } catch (err) {
        const delay = this.#delays[attempt];
        if (delay === undefined || this.ending || !isRetryable(err)) throw err;
        logger.warn({ err, attempt: attempt + 1 }, "Database not reachable, trying again");
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
}
