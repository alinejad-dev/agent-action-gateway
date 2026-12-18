// A local fake of the Slack parts the approval process uses (tests only; not a test file itself).
//   HTTP  POST /api/auth.test, /api/apps.connections.open, /api/chat.postMessage, /api/chat.update
//   WebSocket  the Socket Mode connection: "hello" on open, envelopes pushed by the test, acks recorded
// Minimal RFC 6455 on node:http (no extra package): text, ping/pong and close frames, payloads < 64 KiB.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

export const FAKE_TEAM = 'T0FAKE00001';
export const FAKE_BOT_USER = 'U0FAKEBOT01';
export const FAKE_APP_TOKEN = 'xapp-1-A0FAKE00001-1234567890123-' + 'f'.repeat(64);
export const FAKE_BOT_TOKEN = 'xoxb-1234567890123-1234567890123-' + 'F'.repeat(24);

export type ApiCall = { method: string; token: string; body: Record<string, unknown> };
export type Ack = { envelopeId: string; at: number };
export type HttpAnswer = { status: number; headers?: Record<string, string> };
type Queued = { body: Record<string, unknown>; http: HttpAnswer };

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode: number, payload: Buffer): Buffer {
  if (payload.length >= 65_536) throw new Error('fakeSlack: frame too large');
  const head =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([head, payload]);
}

/** Reads complete client frames (always masked) from the buffer; returns what is left. */
function readFrames(buffer: Buffer, onFrame: (opcode: number, payload: Buffer) => void): Buffer {
  let rest = buffer;
  for (;;) {
    if (rest.length < 2) return rest;
    const opcode = (rest[0] as number) & 0x0f;
    let length = (rest[1] as number) & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (rest.length < 4) return rest;
      length = rest.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (rest.length < 10) return rest;
      length = Number(rest.readBigUInt64BE(2));
      offset = 10;
    }
    if (rest.length < offset + 4 + length) return rest;
    const mask = rest.subarray(offset, offset + 4);
    const payload = Buffer.from(rest.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < payload.length; i += 1) payload[i] = (payload[i] as number) ^ (mask[i % 4] as number);
    rest = rest.subarray(offset + 4 + length);
    onFrame(opcode, payload);
  }
}

export type FakeSlack = Readonly<{
  apiUrl: string; // slackApiUrl for the WebClient: http://127.0.0.1:<port>/api/
  calls: ApiCall[];
  acks: Ack[];
  /** Resolves when a Socket Mode connection has received its "hello". */
  connected: () => Promise<void>;
  /** Pushes one interactive envelope; returns its envelope id and the time it was sent. */
  sendInteractive: (payload: Record<string, unknown>) => { envelopeId: string; at: number };
  /** Waits until the envelope is acknowledged (or the time is up). */
  waitForAck: (envelopeId: string, timeoutMs?: number) => Promise<Ack | null>;
  waitFor: (check: () => boolean, timeoutMs?: number) => Promise<boolean>;
  /** Next answers for a Slack method, e.g. { ok: false, error: 'channel_not_found' }; optional HTTP status/headers. */
  answerNext: (method: string, answer: Record<string, unknown>, http?: HttpAnswer) => void;
  openSockets: () => number;
  close: () => Promise<void>;
}>;

export async function startFakeSlack(): Promise<FakeSlack> {
  const calls: ApiCall[] = [];
  const acks: Ack[] = [];
  const sockets = new Set<Socket>();
  const queued = new Map<string, Queued[]>();
  let ready: Socket | null = null;
  let onReady: (() => void)[] = [];
  let envelopes = 0;
  let posted = 0;

  const answer = (method: string, body: Record<string, unknown>, port: number): Record<string, unknown> => {
    switch (method) {
      case 'auth.test':
        return { ok: true, team: 'Fake', team_id: FAKE_TEAM, user_id: FAKE_BOT_USER, bot_id: 'B0FAKEBOT01' };
      case 'apps.connections.open':
        return { ok: true, url: `ws://127.0.0.1:${port}/link/?ticket=fake-ticket` };
      case 'chat.postMessage':
        posted += 1;
        return { ok: true, channel: body.channel, ts: `1797500000.${String(posted).padStart(6, '0')}` };
      case 'chat.update':
        return { ok: true, channel: body.channel, ts: body.ts };
      default:
        return { ok: false, error: 'unknown_method' };
    }
  };

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      if ((request.headers['content-type'] ?? '').includes('application/json')) {
        body = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
      } else {
        for (const [key, value] of new URLSearchParams(text)) {
          body[key] = key === 'blocks' ? JSON.parse(value) : value;
        }
      }
      const method = (request.url ?? '').replace(/^\/api\//, '').split('?')[0] ?? '';
      const token = (request.headers.authorization ?? '').replace(/^Bearer /, '');
      calls.push({ method, token, body });
      const port = (server.address() as { port: number }).port;
      const next = queued.get(method)?.shift();
      const http = next?.http ?? { status: 200 };
      response.writeHead(http.status, { 'Content-Type': 'application/json', ...http.headers });
      response.end(JSON.stringify(next?.body ?? answer(method, body, port)));
    });
  });

  server.on('upgrade', (request: IncomingMessage, socket: Socket) => {
    const key = request.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
      if (ready === socket) ready = null;
    });
    socket.on('error', () => undefined);
    let pending: Buffer = Buffer.alloc(0);
    socket.on('data', (data: Buffer) => {
      pending = readFrames(Buffer.concat([pending, data]), (opcode, payload) => {
        if (opcode === 0x1) {
          const message = JSON.parse(payload.toString('utf8')) as { envelope_id?: unknown };
          if (typeof message.envelope_id === 'string') {
            acks.push({ envelopeId: message.envelope_id, at: performance.now() });
          }
        } else if (opcode === 0x9) {
          socket.write(frame(0xa, payload));
        } else if (opcode === 0x8) {
          socket.end(frame(0x8, Buffer.alloc(0)));
        }
      });
    });
    const hello = {
      type: 'hello',
      num_connections: 1,
      debug_info: { host: 'fake' },
      connection_info: { app_id: 'A0FAKE00001' },
    };
    socket.write(frame(0x1, Buffer.from(JSON.stringify(hello))));
    ready = socket;
    const waiting = onReady;
    onReady = [];
    for (const resolve of waiting) resolve();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const waitFor = async (check: () => boolean, timeoutMs = 3000): Promise<boolean> => {
    const end = performance.now() + timeoutMs;
    while (!check()) {
      if (performance.now() > end) return false;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return true;
  };

  return {
    apiUrl: `http://127.0.0.1:${port}/api/`,
    calls,
    acks,
    connected: () =>
      ready !== null ? Promise.resolve() : new Promise<void>((resolve) => onReady.push(resolve)),
    sendInteractive: (payload) => {
      if (ready === null) throw new Error('fakeSlack: no Socket Mode connection');
      envelopes += 1;
      const envelopeId = `env-${envelopes}`;
      const envelope = { envelope_id: envelopeId, type: 'interactive', accepts_response_payload: false, payload };
      const at = performance.now();
      ready.write(frame(0x1, Buffer.from(JSON.stringify(envelope))));
      return { envelopeId, at };
    },
    waitForAck: async (envelopeId, timeoutMs = 3000) => {
      await waitFor(() => acks.some((ack) => ack.envelopeId === envelopeId), timeoutMs);
      return acks.find((ack) => ack.envelopeId === envelopeId) ?? null;
    },
    waitFor,
    answerNext: (method, next, http = { status: 200 }) => {
      const list = queued.get(method) ?? [];
      list.push({ body: next, http });
      queued.set(method, list);
    },
    openSockets: () => sockets.size,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}