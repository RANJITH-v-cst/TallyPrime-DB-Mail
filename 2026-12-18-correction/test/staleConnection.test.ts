import * as http from 'http';
import { AddressInfo } from 'net';
import { TallyClient } from '../src/tally/client';

/**
 * Regression tests for the "works on day 1, fails after Tally sat idle overnight" problem.
 * Cause: kept-alive sockets that Tally/Windows had silently dropped were reused and failed with
 * ECONNRESET, which was reported as "TallyPrime is unreachable".
 */
describe('TallyClient idle-connection resilience', () => {
  let server: http.Server;
  let port: number;
  let connections = 0;
  let requests = 0;
  // Number of upcoming connections the fake Tally should drop immediately (simulates a dead/stale socket)
  let dropNextConnections = 0;

  const COMPANY_XML = '<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="Acme"><NAME>Acme</NAME></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>';

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requests++;
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end(COMPANY_XML);
      });
    });
    server.on('connection', (socket) => {
      connections++;
      if (dropNextConnections > 0) {
        dropNextConnections--;
        socket.destroy(); // the client sees ECONNRESET / socket hang up
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    connections = 0;
    requests = 0;
    dropNextConnections = 0;
  });

  test('every request uses a brand-new connection (no keep-alive reuse)', async () => {
    const client = new TallyClient({ host: '127.0.0.1', port, timeoutMs: 5000 });
    await client.sendXml('<ENVELOPE/>');
    await client.sendXml('<ENVELOPE/>');
    await client.sendXml('<ENVELOPE/>');
    expect(requests).toBe(3);
    expect(connections).toBe(3);
  });

  test('a dropped connection is repeated once on a new connection (sendXml)', async () => {
    const client = new TallyClient({ host: '127.0.0.1', port, timeoutMs: 5000 });
    dropNextConnections = 1;
    const xml = await client.sendXml('<ENVELOPE/>');
    expect(xml).toContain('Acme');
    expect(connections).toBe(2);
  });

  test('a dropped connection is repeated once on a new connection (exportBinary)', async () => {
    const client = new TallyClient({ host: '127.0.0.1', port, timeoutMs: 5000 });
    dropNextConnections = 1;
    const buf = await client.exportBinary('<ENVELOPE/>');
    expect(buf.toString()).toContain('Acme');
  });

  test('ping succeeds on the first attempt when Tally answers', async () => {
    const client = new TallyClient({ host: '127.0.0.1', port, timeoutMs: 5000 });
    expect(await client.ping()).toBe(true);
  });

  test('pingWithRetry recovers after several failed attempts instead of reporting "unreachable"', async () => {
    const client = new TallyClient({ host: '127.0.0.1', port, timeoutMs: 5000 });
    // sendXml itself repeats once per call, so dropping 4 connections makes the first 2 ping attempts fail
    dropNextConnections = 4;
    const ok = await client.pingWithRetry(undefined, 'TEST', { delaysMs: [50, 50, 50], attemptTimeoutMs: 3000 });
    expect(ok).toBe(true);
  });

  test('pingWithRetry returns false when Tally is really down', async () => {
    const closedServer = http.createServer();
    await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
    const deadPort = (closedServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));

    const client = new TallyClient({ host: '127.0.0.1', port: deadPort, timeoutMs: 2000 });
    const ok = await client.pingWithRetry(undefined, 'DOWN', { delaysMs: [20, 20], attemptTimeoutMs: 1000 });
    expect(ok).toBe(false);
  });

  test('pingWithRetry stops immediately when the signal is aborted', async () => {
    const client = new TallyClient({ host: '127.0.0.1', port: 1, timeoutMs: 1000 });
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    const ok = await client.pingWithRetry(controller.signal, 'ABORT', { delaysMs: [5000, 5000], attemptTimeoutMs: 1000 });
    expect(ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
