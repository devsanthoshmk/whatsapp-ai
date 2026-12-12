import type { ArchiveData } from './archive';
import type { BaileysEventMap, GroupMetadata, SignalDataTypeMap, SignalKeyStore, WAMessage, WASocket } from 'baileys';
import { Archive } from './archive';
import { DurableObject } from 'cloudflare:workers';
import makeSocket, { BufferJSON, DisconnectReason, fetchLatestBaileysVersion, initAuthCreds, jidNormalizedUser, proto } from 'baileys';

interface Env {
  ADMIN_TOKEN?: string;
  SESSION: DurableObjectNamespace<Session>;
}

const noop = () => {};
const logger = {
  level: 'silent', child: () => logger,
  trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop,
};

function describeError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const output = error instanceof Error && 'output' in error ? error.output : undefined;
  const code = typeof output === 'object' && output && 'statusCode' in output &&
    typeof output.statusCode === 'number' ? output.statusCode : undefined;
  const data = error instanceof Error && 'data' in error ? error.data : undefined;
  const cause = typeof data === 'object' && data && 'firstCause' in data &&
    typeof data.firstCause === 'string' ? data.firstCause.replace(/[0-9]{5,}/g, '[redacted]') : undefined;
  return { message, code, cause };
}

export default {
  async fetch(request: Request, env: Env) {
    if (!env.ADMIN_TOKEN ||
        request.headers.get('Authorization') !== `Bearer ${env.ADMIN_TOKEN}`) {
      return new Response(null, { status: 404 });
    }
    const response = await env.SESSION.getByName('demo-session').fetch(request);
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(response.body, { status: response.status, headers });
  },
};

export class Session extends DurableObject<Env> {
  socket?: WASocket;
  connecting?: Promise<void>;
  status: { connection: string; savedCredentials?: boolean; code?: number; error?: string } = { connection: 'idle' };
  qr?: string;
  received = new Map<string, string>();
  historyMessages = 0;
  textMessages: { chat: string; fromMe: boolean; text: string }[] = [];
  archive = new Archive(this.ctx.storage);
  historyResults = new Map<string, number>();

  async connect() {
    const storage = this.ctx.storage;
    const saved = await storage.get<string>('creds');
    const creds = saved ? JSON.parse(saved, BufferJSON.reviver) : initAuthCreds();
    const keys: SignalKeyStore = {
      async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
        const entries = await storage.get<string>(ids.map(id => `key:${type}:${id}`));
        return Object.fromEntries(ids.flatMap(id => {
          const value = entries.get(`key:${type}:${id}`);
          if (value === undefined) return [];
          const decoded = JSON.parse(value, BufferJSON.reviver);
          return [[id, type === 'app-state-sync-key'
            ? proto.Message.AppStateSyncKeyData.fromObject(decoded)
            : decoded]];
        })) as Record<string, SignalDataTypeMap[T]>;
      },
      async set(data) {
        await storage.transaction(async txn => {
          for (const [type, values] of Object.entries(data)) {
            for (const [id, value] of Object.entries(values)) {
              const key = `key:${type}:${id}`;
              if (value == null) await txn.delete(key);
              else await txn.put(key, JSON.stringify(value, BufferJSON.replacer));
            }
          }
        });
      },
    };

    const { version } = await fetchLatestBaileysVersion();
    const socket = makeSocket({
      version,
      auth: { creds, keys },
      logger,
      syncFullHistory: true,
      markOnlineOnConnect: false,
      connectTimeoutMs: 15000,
      defaultQueryTimeoutMs: 15000,
    });
    this.socket = socket;
    this.ctx.waitUntil(new Promise<void>(resolve => socket.ws.once('close', () => resolve())));
    this.status = { connection: 'connecting', savedCredentials: Boolean(saved) };
    socket.ev.on('creds.update', () => {
      this.ctx.waitUntil(storage.put('creds', JSON.stringify(creds, BufferJSON.replacer)));
    });
    const count = (messages: WAMessage[], history = false) => {
      if (history) this.historyMessages += messages.length;
      for (const { key, message } of messages) {
        if (!key.id || !key.remoteJid) continue;
        this.received.set(`${key.remoteJid}:${key.id}`, key.remoteJid);
        const text = message?.conversation ?? message?.extendedTextMessage?.text;
        if (typeof text === 'string') {
          this.textMessages.push({ chat: key.remoteJid, fromMe: Boolean(key.fromMe), text });
          if (this.textMessages.length > 100) this.textMessages.shift();
        }
      }
    };
    const save = (data: ArchiveData) => this.archive.save(data);
    socket.ev.on('messages.upsert', ({ messages }) => {
      save({ messages });
      count(messages);
    });
    socket.ev.on('messaging-history.set', data => {
      save(data);
      count(data.messages, true);
      if (data.peerDataRequestSessionId) {
        this.historyResults.set(data.peerDataRequestSessionId, data.messages.length);
      }
    });
    socket.ev.on('chats.upsert', chats => save({ chats }));
    socket.ev.on('chats.update', chats => save({ chats }));
    socket.ev.on('contacts.upsert', contacts => save({ contacts }));
    socket.ev.on('contacts.update', contacts => save({ contacts }));
    socket.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {
      if (qr) this.qr = qr;
      if (connection) this.status = { ...this.status, connection };
      if (connection === 'open' || connection === 'close') this.qr = undefined;
      if (connection === 'open' && socket.user?.id) {
        const id = jidNormalizedUser(socket.user.id);
        save({ contacts: [{ id, name: socket.user.name }], chats: [{ id, name: socket.user.name }] });
      }
      if (connection === 'close') {
        if (this.socket === socket) this.socket = undefined;
        const { code } = describeError(lastDisconnect?.error);
        this.status = { ...this.status, connection, code, error: lastDisconnect?.error?.message };
        if (code === DisconnectReason.restartRequired) {
          this.ctx.waitUntil(storage.sync().then(() => this.connect()));
        }
      }
    });
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    const params = url.searchParams;
    const route = `${request.method} ${url.pathname}`;
    const chat = params.get('chat');
    const active = this.socket;
    const limit = Math.max(1, Math.min(100, Number.parseInt(params.get('limit') ?? '', 10) || 20));
    if (route === 'POST /connect') {
      try {
        if (!this.socket) {
          this.connecting ??= this.connect().finally(() => { this.connecting = undefined; });
          await this.connecting;
        }
      } catch (error) {
        return Response.json({ error: describeError(error).message, cause: describeError(error).cause }, { status: 500 });
      }
    } else if (route === 'POST /disconnect') {
      await this.connecting;
      const socket = this.socket;
      this.socket = undefined;
      await socket?.end(undefined);
      this.status = { ...this.status, connection: 'idle' };
    } else if (route === 'GET /self') {
      const id = active?.user?.id;
      return Response.json(id ? { id: jidNormalizedUser(id), lid: active?.user?.lid } : {}, {
        status: id ? 200 : 409,
      });
    } else if (route === 'GET /chats' || route === 'GET /contacts') {
      const table = route === 'GET /chats' ? 'chats' : 'contacts';
      return Response.json({ [table]: this.archive.search(table, params.get('q') ?? '', limit, params.get('after') ?? '') });
    } else if (route === 'GET /groups' || route === 'GET /group') {
      if (this.status.connection !== 'open' || !active) return new Response(null, { status: 409 });
      if (route === 'GET /group') {
        if (!chat?.endsWith('@g.us')) return new Response(null, { status: 400 });
        const group = await active.groupMetadata(chat);
        return Response.json({ id: group.id, name: group.subject, participantCount: group.participants.length });
      }
      const groups = Object.values(await active.groupFetchAllParticipating())
        .map(group => ({ id: group.id, name: group.subject, participantCount: group.participants.length }));
      this.archive.save({ chats: groups });
      const query = (params.get('q') ?? '').toLowerCase();
      return Response.json({ groups: groups.filter(group =>
        group.name?.toLowerCase().includes(query) || group.id.includes(query)) });
    } else if (route === 'GET /search') {
      const query = params.get('q') ?? '';
      const after = params.get('after') ?? '';
      return Response.json({
        contacts: this.archive.search('contacts', query, limit, after),
        chats: this.archive.search('chats', query, limit, after),
      });
    } else if (route === 'GET /lookup') {
      if (this.status.connection !== 'open' || !active) return new Response(null, { status: 409 });
      const number = params.get('number') ?? '';
      if (!/^\+?[0-9]{6,15}$/.test(number)) return new Response(null, { status: 400 });
      return Response.json({ matches: await active.onWhatsApp(number.replace(/^\+/, '')) ?? [] });
    } else if (route === 'POST /history') {
      if (this.status.connection !== 'open' || !active) return new Response(null, { status: 409 });
      if (!chat) return new Response(null, { status: 400 });
      const anchor = this.archive.sql.exec<{ id: string; timestamp: number; fromMe: number }>(
        'SELECT id, timestamp, fromMe FROM messages WHERE chat = ? ORDER BY timestamp, id LIMIT 1', chat
      ).toArray()[0];
      if (!anchor) return Response.json({ error: 'No stored message to use as a history anchor' }, { status: 409 });
      const requestId = await active.fetchMessageHistory(limit, {
        remoteJid: chat, id: anchor.id, fromMe: Boolean(anchor.fromMe),
      }, anchor.timestamp * 1000);
      return Response.json({ requestId }, { status: 202 });
    } else if (route === 'GET /history') {
      const messages = this.historyResults.get(params.get('id') ?? '');
      return Response.json({ received: messages !== undefined, messages: messages ?? 0 });
    } else if (route === 'GET /qr') {
      return this.qr ? new Response(this.qr) : new Response(null, { status: 404 });
    } else if (route === 'GET /messages') {
      const before = Number(params.get('before') ?? Number.MAX_SAFE_INTEGER);
      if (chat && !Number.isSafeInteger(before)) return new Response(null, { status: 400 });
      return Response.json({ messages: chat
        ? this.archive.messages(chat, before, params.get('beforeId') ?? '', limit)
        : this.textMessages });
    } else if (route === 'POST /group-admin-test') {
      if (this.status.connection !== 'open' || !active) return new Response(null, { status: 409 });
      const socket = active;
      const groups = Object.values(await socket.groupFetchAllParticipating());
      const matches = groups.filter(group => group.subject?.trim().toLowerCase() === 'weekend atti');
      if (matches.length !== 1) return Response.json({ matches: matches.length }, { status: 409 });
      const chat = matches[0].id;
      const original = await socket.groupMetadata(chat);
      const selfIds = [socket.user?.id, socket.user?.lid].filter(Boolean).map(jidNormalizedUser);
      const member = original.participants.find(participant =>
        [participant.id, participant.phoneNumber, participant.lid]
          .filter(Boolean).map(jidNormalizedUser).some(id => selfIds.includes(id)));
      const checks: Record<string, boolean | ChangeResult> = { mentionedLinkedAccount: false, groupUpdateObserved: false };
      if (member) {
        const display = member.phoneNumber ?? member.id;
        const sent = await socket.sendMessage(chat, {
          text: `@${display.split('@')[0]} AI application test in the Weekend Atti dummy group. This checks WhatsApp mentions.`,
          mentions: [member.id],
        });
        checks.mentionedLinkedAccount = Boolean(sent?.message?.extendedTextMessage?.contextInfo?.mentionedJid?.includes(member.id));
      }
      const onUpdate = (updates: BaileysEventMap['groups.update']) => {
        if (updates.some(update => update.id === chat)) checks.groupUpdateObserved = true;
      };
      socket.ev.on('groups.update', onUpdate);
      type ChangeResult = { changed: boolean; restored: boolean; error?: number | string; restoreError?: number | string };
      const testChange = async <K extends keyof GroupMetadata, T>(
        field: K, temporary: T, update: (value: T) => Promise<unknown>, normalize: (value: GroupMetadata[K]) => T,
      ) => {
        const initial = normalize(original[field]);
        const result: ChangeResult = { changed: false, restored: false };
        try {
          await update(temporary);
          result.changed = normalize((await socket.groupMetadata(chat))[field]) === temporary;
        } catch (error) {
          result.error = describeError(error).code ?? describeError(error).message;
        } finally {
          try {
            const current = normalize((await socket.groupMetadata(chat))[field]);
            if (current === temporary) await update(initial);
            result.restored = normalize((await socket.groupMetadata(chat))[field]) === initial;
          } catch (error) {
            result.restoreError = describeError(error).code ?? describeError(error).message;
          }
        }
        return result;
      };
      try {
        checks.description = await testChange('desc',
          'Temporary AI application test in the Weekend Atti dummy group.',
          value => socket.groupUpdateDescription(chat, value), value => value ?? '');
        checks.editPermission = await testChange('restrict', !original.restrict,
          value => socket.groupSettingUpdate(chat, value ? 'locked' : 'unlocked'), Boolean);
        return Response.json(checks);
      } finally {
        socket.ev.off('groups.update', onUpdate);
      }
    } else if (route === 'POST /group-test') {
      if (this.status.connection !== 'open' || !active) return new Response(null, { status: 409 });
      const socket = active;
      const groups = Object.values(await socket.groupFetchAllParticipating());
      const matches = groups.filter(group => group.subject?.trim().toLowerCase() === 'weekend atti');
      if (matches.length !== 1) return Response.json({ matches: matches.length }, { status: 409 });
      const chat = matches[0].id;
      const checks = { sent: false, replied: false, reacted: false };
      try {
        const sent = await socket.sendMessage(chat, {
          text: 'This is a test of our AI application in the Weekend Atti dummy group.',
        });
        if (!sent?.key?.id) throw new Error('Send did not return a message ID');
        checks.sent = true;
        const reply = await socket.sendMessage(chat, {
          text: 'Testing a quoted reply from the Cloudflare Worker.',
        }, { quoted: sent });
        checks.replied = Boolean(reply?.key?.id);
        const reaction = await socket.sendMessage(chat, { react: { text: '👍', key: sent.key } });
        checks.reacted = Boolean(reaction?.key?.id);
        return Response.json(checks);
      } catch (error) {
        return Response.json({ ...checks, error: describeError(error).message }, { status: 502 });
      }
    } else if (route === 'POST /self-test') {
      if (this.status.connection !== 'open' || !this.socket?.user?.id) {
        return Response.json({ error: 'WhatsApp is disconnected' }, { status: 409 });
      }
      try {
        const sent = await this.socket.sendMessage(jidNormalizedUser(this.socket.user.id), {
          text: 'WhatsApp self-chat test from the temporary Cloudflare Worker.',
        });
        return Response.json({ sent: Boolean(sent?.key.id) });
      } catch (error) {
        return Response.json({ error: describeError(error).message, cause: describeError(error).cause }, { status: 500 });
      }
    } else if (route !== 'GET /status') {
      return new Response(null, { status: 404 });
    }
    return Response.json({
      ...this.status,
      qrReady: Boolean(this.qr),
      historyMessages: this.historyMessages,
      receivedMessages: this.received.size,
      receivedChats: new Set(this.received.values()).size,
    });
  }
}
