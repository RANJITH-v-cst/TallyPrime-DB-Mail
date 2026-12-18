import * as http from 'http';
import axios, { AxiosInstance, AxiosResponse } from 'axios';
import { TallyConfig } from '../config/types';
import { logger } from '../utils/logger';

export class TallyTimeoutError extends Error {
  public readonly isTimeout = true;
  public readonly code = 'ETIMEDOUT';
  constructor(message: string = 'TallyPrime request timed out') {
    super(message);
    this.name = 'TallyTimeoutError';
    Object.setPrototypeOf(this, TallyTimeoutError.prototype);
  }
}

/** Errors that mean "the connection itself was bad", so a request on a brand-new connection can succeed. */
const TRANSIENT_CONNECTION_ERROR = /ECONNRESET|EPIPE|ECONNABORTED|ETIMEDOUT|socket hang up|aborted|EAI_AGAIN|ECONNREFUSED/i;

export function isTransientConnectionError(err: any): boolean {
  if (!err) return false;
  if (err.isTimeout || err.name === 'TallyTimeoutError') return true;
  return TRANSIENT_CONNECTION_ERROR.test(`${err.code || ''} ${err.message || ''}`);
}

export interface PingRetryOptions {
  /** Delays (ms) to wait before each further attempt. Default: 3s, 10s, 20s (4 attempts, ~33s of waiting). */
  delaysMs?: number[];
  /** Timeout (ms) for each individual ping attempt. Default: 15000. */
  attemptTimeoutMs?: number;
}

export class TallyClient {
  private client: AxiosInstance;
  private host: string;
  private port: number;

  constructor(config: TallyConfig) {
    this.host = config.host || '127.0.0.1';
    this.port = config.port || 9000;

    // IMPORTANT (idle-overnight fix): never reuse sockets. Node/Electron keep HTTP connections alive by default.
    // TallyPrime (or Windows) closes an idle connection overnight; the next request then picked the dead socket
    // from the pool and failed with ECONNRESET / "socket hang up", which showed up as
    // "TallyPrime is unreachable" even though Tally was running fine. A fresh connection per request avoids it.
    const httpAgent = new http.Agent({ keepAlive: false });

    this.client = axios.create({
      baseURL: `http://${this.host}:${this.port}`,
      timeout: config.timeoutMs || 60000, // 60s per-company timeout
      httpAgent,
      headers: {
        'Content-Type': 'text/xml;charset=utf-8',
        'Accept': '*/*',
        Connection: 'close',
      },
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });
  }

  public getHost(): string {
    return this.host;
  }

  public getPort(): number {
    return this.port;
  }

  /**
   * Checks if TallyPrime is reachable using an isolated Company collection with FETCH.
   * Completely avoids Form:Company "No PARTS" UI errors.
   * @param timeoutMs per-attempt timeout (default 15s: the first request after a long idle period can be slow).
   */
  async ping(signal?: AbortSignal, companyName?: string, timeoutMs: number = 15000): Promise<boolean> {
    const compLabel = companyName ? ` for "${companyName}"` : '';
    const startTime = Date.now();
    logger.info(`[Tally:ping] START${compLabel}`);
    try {
      const pingXml = `<ENVELOPE>
 <HEADER>
  <VERSION>1</VERSION>
  <TALLYREQUEST>Export</TALLYREQUEST>
  <TYPE>Collection</TYPE>
  <ID>ADV Company Coll</ID>
 </HEADER>
 <BODY>
  <DESC>
   <STATICVARIABLES>
    <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   </STATICVARIABLES>
   <TDL>
    <TDLMESSAGE>
     <COLLECTION NAME="ADV Company Coll" ISMODIFY="No" ISFIXED="No">
      <TYPE>Company</TYPE>
      <FETCH>Name</FETCH>
     </COLLECTION>
    </TDLMESSAGE>
   </TDL>
  </DESC>
 </BODY>
</ENVELOPE>`;
      await this.sendXml(pingXml, timeoutMs, signal);
      const duration = Date.now() - startTime;
      logger.info(`[Tally:ping] END${compLabel} (${duration}ms) - SUCCESS`);
      return true;
    } catch (err: any) {
      const duration = Date.now() - startTime;
      logger.warn(`[Tally:ping] END${compLabel} (${duration}ms) - FAILED: ${err.code || ''} ${err.message}`);
      return false;
    }
  }

  /**
   * Pings Tally several times, each on a brand-new connection, before declaring it unreachable.
   * Returns true as soon as one attempt succeeds. Stops early if the signal is aborted.
   */
  async pingWithRetry(signal?: AbortSignal, companyName?: string, options: PingRetryOptions = {}): Promise<boolean> {
    const delays = options.delaysMs ?? [3000, 10000, 20000];
    const attemptTimeout = options.attemptTimeoutMs ?? 15000;
    const compLabel = companyName ? ` for "${companyName}"` : '';

    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (signal?.aborted) return false;
      const ok = await this.ping(signal, companyName, attemptTimeout);
      if (ok) {
        if (attempt > 0) {
          logger.info(`[Tally:ping] Recovered${compLabel} on attempt ${attempt + 1}/${delays.length + 1}.`);
        }
        return true;
      }
      if (attempt < delays.length) {
        logger.warn(`[Tally:ping] Attempt ${attempt + 1}/${delays.length + 1} failed${compLabel}. Retrying in ${delays[attempt] / 1000}s on a new connection...`);
        await this.sleep(delays[attempt], signal);
      }
    }
    return false;
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * Sends an XML request to Tally and returns string response.
   * A request that fails with a connection-level error (reset / hang up / refused) is repeated ONCE
   * on a new connection before the error is reported. Timeouts are NOT repeated here (they are handled by the callers).
   */
  async sendXml(xmlPayload: string, customTimeout?: number, signal?: AbortSignal): Promise<string> {
    try {
      return await this.postOnce<string>(xmlPayload, 'text', customTimeout, signal);
    } catch (err: any) {
      if (this.isConnectionLevelFailure(err) && !signal?.aborted) {
        logger.warn(`[Tally:sendXml] Connection-level failure (${err.code || err.message}). Repeating once on a new connection...`);
        await this.sleep(750, signal);
        try {
          return await this.postOnce<string>(xmlPayload, 'text', customTimeout, signal);
        } catch (err2: any) {
          return this.rethrow(err2, 'sendXml');
        }
      }
      return this.rethrow(err, 'sendXml');
    }
  }

  /**
   * Sends an XML export request and returns response as raw Buffer (for binary Excel exports).
   */
  async exportBinary(xmlPayload: string, customTimeout?: number, signal?: AbortSignal): Promise<Buffer> {
    try {
      const data = await this.postOnce<ArrayBuffer>(xmlPayload, 'arraybuffer', customTimeout, signal);
      return Buffer.from(data);
    } catch (err: any) {
      if (this.isConnectionLevelFailure(err) && !signal?.aborted) {
        logger.warn(`[Tally:exportBinary] Connection-level failure (${err.code || err.message}). Repeating once on a new connection...`);
        await this.sleep(750, signal);
        try {
          const data = await this.postOnce<ArrayBuffer>(xmlPayload, 'arraybuffer', customTimeout, signal);
          return Buffer.from(data);
        } catch (err2: any) {
          return this.rethrow(err2, 'exportBinary');
        }
      }
      return this.rethrow(err, 'exportBinary');
    }
  }

  private async postOnce<T>(
    xmlPayload: string,
    responseType: 'text' | 'arraybuffer',
    customTimeout?: number,
    signal?: AbortSignal
  ): Promise<T> {
    const response: AxiosResponse<T> = await this.client.post('/', xmlPayload, {
      headers: { 'Content-Type': 'text/xml;charset=utf-8', Connection: 'close' },
      responseType,
      timeout: customTimeout || this.client.defaults.timeout,
      signal,
    });
    return response.data;
  }

  /** ECONNRESET / socket hang up / EPIPE are what a stale or dropped socket looks like. Timeouts are not repeated here. */
  private isConnectionLevelFailure(err: any): boolean {
    if (axios.isCancel(err) || err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError') return false;
    if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT' || /timeout/i.test(err?.message || '')) return false;
    return /ECONNRESET|EPIPE|socket hang up|ECONNREFUSED|EAI_AGAIN/i.test(`${err?.code || ''} ${err?.message || ''}`);
  }

  private rethrow(err: any, context: string): never {
    this.handleError(err, context);
    if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || /timeout/i.test(err.message || '')) {
      throw new TallyTimeoutError(err.message || `TallyPrime request timed out after ${this.client.defaults.timeout}ms`);
    }
    throw err;
  }

  private handleError(err: any, context: string): void {
    if (axios.isCancel(err) || err.code === 'ERR_CANCELED' || err.name === 'CanceledError') {
      logger.warn(`TallyPrime request was canceled / aborted during ${context}.`);
      return;
    }
    if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND') {
      logger.warn(`TallyPrime connection failed at ${this.host}:${this.port} (${err.code}). Ensure TallyPrime is running with ODBC/HTTP enabled.`);
    } else if (err.code === 'ETIMEDOUT' || err.code === 'ECONNABORTED') {
      logger.warn(`TallyPrime request timed out after ${this.client.defaults.timeout}ms during ${context}.`);
    } else {
      logger.error(`TallyPrime request error during ${context}: ${err.code || ''} ${err.message}`);
    }
  }
}
