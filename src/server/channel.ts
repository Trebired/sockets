import { ASK_EVENT, CHANGE_EVENT, DENIED_EVENT, parseRoom, roomFor, text, type RoomReply } from "#qkhazf8njk4y";
import { bindConnection, type ConnectionState } from "./connection.js";
import { runGuards } from "./guards.js";
import { createPresenceTracker, stateOf } from "./live.js";
import { socketsLog } from "./logging.js";
import { createRoomRegistry } from "./rooms.js";
import type {
  AskOptions,
  Channel,
  ChannelNamespace,
  ChannelOptions,
  ChannelServer,
  ChannelSocket,
  InboundHandler,
  RoomDefinition,
  SocketFilter,
  SocketGuard,
  SocketPrepare,
} from "./types.js";

const channels = new Set<Channel>();
const kindOwners = new Map<string, Channel>();

function guardList(guard: ChannelOptions["guard"]): SocketGuard[] {
  const list = (Array.isArray(guard) ? guard : [guard]).filter((entry) => typeof entry === "function");
  if (!list.length) throw new Error("A socket channel needs a guard. Pass loopbackOnly(), a session guard or another middleware.");
  return list as SocketGuard[];
}

function normalizeNamespace(value: unknown) {
  const namespace = text(value);
  if (!namespace.startsWith("/") || namespace === "/") throw new Error(`A socket channel needs its own namespace, got "${namespace}".`);
  return namespace;
}

function connectionState(options: ChannelOptions, namespace: string): ConnectionState {
  const logger = socketsLog(options.logger);
  const events = new Map(Object.entries(options.events || {}));
  return {
    events,
    live: {
      events,
      handlers: new Map(Object.entries(options.state || {})),
      logger,
      namespace,
      options,
      presence: createPresenceTracker(options.presence, logger),
      values: new Map(),
    },
    logger,
    namespace,
    options,
    pending: new Map(),
    rooms: createRoomRegistry(options, logger),
    sockets: new Map(),
    tickets: new Map(),
  };
}

async function reauthorizeSocket(state: ConnectionState, socket: ChannelSocket) {
  let dropped = 0;
  for (const roomName of state.rooms.roomsOf(socket)) {
    const room = parseRoom(roomName);
    if (room && (await state.rooms.authorize(socket, room))) continue;
    socket.leave?.(roomName);
    state.rooms.left(socket, roomName);
    socket.emit?.(DENIED_EVENT, { room: roomName });
    dropped += 1;
  }
  return dropped;
}

const DEFAULT_ASK_TIMEOUT_MS = 10_000;

function askSocket(socket: ChannelSocket, name: string, payload: unknown, timeoutMs: number) {
  return new Promise<RoomReply>((resolve) => {
      let settled = false;
      const finish = (reply: RoomReply) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        resolve(reply);
      };
      const timer = globalThis.setTimeout(() => finish({ error: "timeout", ok: false }), timeoutMs);
      socket.emit?.(ASK_EVENT, { name, payload: payload === undefined ? null : payload }, (reply: unknown) => {
          const value = reply && typeof reply === "object" ? (reply as RoomReply) : null;
          finish(value && typeof value.ok === "boolean" ? value : { error: "bad-reply", ok: false });
      });
  });
}

function matching(state: ConnectionState, filter?: SocketFilter) {
  return [...state.sockets.values()].filter((socket) => typeof filter !== "function" || filter(socket));
}

async function askMatching(state: ConnectionState, filter: SocketFilter, name: unknown, payload?: unknown, options: AskOptions = {}) {
  const event = text(name);
  const targets = matching(state, filter);
  if (!event || !targets.length) return { error: "no-socket", ok: false } as RoomReply<any>;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_ASK_TIMEOUT_MS;
  return (await askSocket(targets[targets.length - 1], event, payload, timeoutMs)) as RoomReply<any>;
}

function channelApi(state: ConnectionState, guards: SocketGuard[]) {
  let attached: ChannelNamespace | null = null;
  return {
    ask: (filter: SocketFilter, name: unknown, payload?: unknown, options?: AskOptions) => askMatching(state, filter, name, payload, options),
    attach(server: ChannelServer) {
      if (attached || typeof server?.of !== "function") return false;
      attached = server.of(state.namespace);
      attached.use?.((socket, next) => runGuards(guards, socket, next));
      attached.on?.("connection", (socket) => bindConnection(state, socket));
      state.logger.info("sockets.channel", "channel attached", { namespace: state.namespace });
      return true;
    },
    broadcast(room: unknown, event: unknown, data?: unknown) {
      const target = parseRoom(room);
      if (!target || !attached) return false;
      attached.to?.(target.room).emit?.(CHANGE_EVENT, { data: data === undefined ? null : data, event: text(event), room: target.room });
      return true;
    },
    defineRoom: (kind: unknown, definition: RoomDefinition) => state.rooms.define(kind, definition),
    disconnect(filter?: SocketFilter) {
      const targets = matching(state, filter);
      targets.forEach((socket) => socket.disconnect?.(true));
      return targets.length;
    },
    namespace: state.namespace,
    on(event: unknown, handler: InboundHandler) {
      const name = text(event);
      if (!name || typeof handler !== "function") return false;
      state.events.set(name, handler);
      return true;
    },
    present: (id: unknown) => state.live.presence.present(id),
    presentIds: () => state.live.presence.ids(),
    async reauthorize(filter?: SocketFilter, prepare?: SocketPrepare) {
      let dropped = 0;
      for (const socket of matching(state, filter)) {
        if (typeof prepare === "function") await prepare(socket);
        dropped += await reauthorizeSocket(state, socket);
      }
      return dropped;
    },
    room: (kind: unknown, id: unknown) => roomFor(kind, id),
    sockets: () => [...state.sockets.values()],
    stateOf: (socket: ChannelSocket) => stateOf(state.live, socket),
  };
}

function createChannel(options: ChannelOptions): Channel {
  const namespace = normalizeNamespace(options && options.namespace);
  const guards = guardList(options && options.guard);
  const state = connectionState(options, namespace);
  const api = channelApi(state, guards);
  state.rooms.publishWith((room, event, data) => api.broadcast(room, event, data));
  const channel: Channel = {
    ...api,
    defineRoom(kind: unknown, definition: RoomDefinition) {
      const safeKind = text(kind);
      const owner = kindOwners.get(safeKind);
      if (owner && owner !== channel) {
        state.logger.warn("sockets.channel", "a room kind is already owned by another channel", { kind: safeKind, owner: owner.namespace });
        return false;
      }
      if (!api.defineRoom(safeKind, definition)) return false;
      kindOwners.set(safeKind, channel);
      return true;
    },
  };
  for (const [kind, definition] of Object.entries(options.rooms || {})) {
    if (!channel.defineRoom(kind, definition)) throw new Error(`Room "${kind}" needs an authorize function and a kind no other channel owns.`);
  }
  channels.add(channel);
  return channel;
}

function broadcast(room: unknown, event: unknown, data?: unknown) {
  const target = parseRoom(room);
  const owner = target ? kindOwners.get(target.kind) : null;
  return Boolean(owner && owner.broadcast(target!.room, event, data));
}

function channelOf(kind: unknown) {
  return kindOwners.get(text(kind)) || null;
}

async function reauthorizeAll(filter?: SocketFilter, prepare?: SocketPrepare) {
  let dropped = 0;
  for (const channel of channels) dropped += await channel.reauthorize(filter, prepare);
  return dropped;
}

function disconnectAll(filter?: SocketFilter) {
  let closed = 0;
  for (const channel of channels) closed += channel.disconnect(filter);
  return closed;
}

export { broadcast, channelOf, createChannel, disconnectAll, reauthorizeAll };
