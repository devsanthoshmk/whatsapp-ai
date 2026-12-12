import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';

type Options = { headers?: HeadersInit; origin: string; handshakeTimeout: number };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export default class WorkerWebSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = WorkerWebSocket.CONNECTING;
  controller = new AbortController();
  socket?: WebSocket;

  constructor(url: URL | string, { headers, origin, handshakeTimeout }: Options) {
    super();
    this.connect(url, headers, origin, handshakeTimeout);
  }

  async connect(url: URL | string, headers: Options['headers'], origin: string, handshakeTimeout: number) {
    const target = new URL(url);
    target.protocol = 'https:';
    const requestHeaders = new Headers(headers);
    requestHeaders.set('Upgrade', 'websocket');
    requestHeaders.set('Origin', origin);
    const timer = setTimeout(() => this.controller.abort(), handshakeTimeout);
    try {
      const response = await fetch(target, {
        headers: requestHeaders,
        signal: this.controller.signal,
      });
      const socket = response.webSocket;
      if (!socket) throw new Error(`WhatsApp WebSocket upgrade returned HTTP ${response.status}`);
      this.socket = socket;
      socket.binaryType = 'arraybuffer';
      let incoming = Promise.resolve();
      socket.addEventListener('message', ({ data }) => {
        incoming = incoming.then(async () => {
          const bytes = data instanceof Blob ? await data.arrayBuffer() : data;
          if (!(bytes instanceof ArrayBuffer) && typeof bytes !== 'string') throw new Error('Unsupported frame');
          const frame = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
          this.emit('message', frame);
        }).catch(error => { this.emit('error', new Error(`Frame conversion: ${message(error)}`)); });
      });
      socket.addEventListener('close', ({ code, reason }) => this.finish(code, reason));
      socket.addEventListener('error', event => this.emit('error', new Error('Native socket: ' + ('error' in event ? message(event.error) : 'unknown error'))));
      socket.accept();
      this.readyState = WorkerWebSocket.OPEN;
      this.emit('open');
    } catch (error) {
      if (this.readyState !== WorkerWebSocket.CLOSING) this.emit('error', error);
      this.finish(1006, '');
    } finally {
      clearTimeout(timer);
    }
  }

  finish(code: number, reason: string) {
    this.readyState = WorkerWebSocket.CLOSED;
    this.emit('close', code, Buffer.from(reason));
  }

  send(data: Uint8Array, callback?: (error?: Error) => void) {
    try {
      if (!this.socket) throw new Error('Socket is unavailable');
      this.socket.send(new Uint8Array(data));
    } catch (error) {
      if (callback) return callback(new Error('Frame send: ' + message(error)));
      throw error;
    }
    callback?.();
  }

  close() {
    this.readyState = WorkerWebSocket.CLOSING;
    if (this.socket) this.socket.close(1000);
    else this.controller.abort();
  }
}
