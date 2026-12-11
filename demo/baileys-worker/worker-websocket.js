import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';

export default class WorkerWebSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = WorkerWebSocket.CONNECTING;
  controller = new AbortController();

  constructor(url, { headers, origin, handshakeTimeout }) {
    super();
    this.connect(url, headers, origin, handshakeTimeout);
  }

  async connect(url, headers, origin, handshakeTimeout) {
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
          const bytes = typeof data?.arrayBuffer === 'function' ? await data.arrayBuffer() : data;
          this.emit('message', Buffer.from(bytes));
        }).catch(error => this.emit('error', new Error(`Frame conversion: ${error.message}`)));
      });
      socket.addEventListener('close', ({ code, reason }) => this.finish(code, reason));
      socket.addEventListener('error', event => this.emit('error', new Error('Native socket: ' + (event.error?.message ?? event.message ?? 'unknown error'))));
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

  finish(code, reason) {
    this.readyState = WorkerWebSocket.CLOSED;
    this.emit('close', code, Buffer.from(reason));
  }

  send(data, callback) {
    try {
      this.socket.send(new Uint8Array(data));
    } catch (error) {
      if (callback) return callback(new Error('Frame send: ' + error.message));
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
