import type {
  DurableObjectState,
  WebSocket as WorkerSocket,
  DurableObjectNamespace,
  RateLimit,
  Request as WorkerRequest,
} from "@cloudflare/workers-types";
import {
  LEASE_MS,
  type Mage,
  type RoomTicket,
  type RunSave,
} from "./src/network/room-contract";

declare const WebSocketPair: new () => { 0: WorkerSocket; 1: WorkerSocket };
interface Seat {
  token: string;
  instance: string;
  signal: string;
}
interface Stored {
  build: string;
  expires: number;
  lease: number;
  host: Mage;
  epoch: number;
  authority: number;
  channel: string;
  seats: Partial<Record<Mage, Seat>>;
  saved: RunSave | null;
  finished: boolean;
  revision: number;
}
interface Subscription {
  epoch: number;
  topics: string[];
  window: number;
  count: number;
}
export interface RoomEnv {
  RUN_ROOMS: DurableObjectNamespace;
  ROOM_ADMISSION: RateLimit;
}
const secret = () => crypto.randomUUID();
const uuid = (x: unknown): x is string =>
  typeof x === "string" && /^[0-9a-f-]{36}$/.test(x);
const reply = (
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
const error = (text: string, status: number) => reply({ error: text }, status);

export async function routeRunRoom(request: Request, env: RoomEnv) {
  const url = new URL(request.url);
  const match =
    /^\/api\/rooms\/([A-Z2-9]{6})\/(create|join|resume|sync|signal)$/.exec(
      url.pathname,
    );
  if (!match) return error("Unknown room route.", 404);
  const origin = request.headers.get("Origin");
  if (
    (origin && origin !== url.origin) ||
    request.headers.get("Sec-Fetch-Site") === "cross-site"
  )
    return error("Open the game on the same site.", 403);
  if (
    match[2] !== "signal" &&
    (request.method !== "POST" ||
      !request.headers.get("Content-Type")?.startsWith("application/json"))
  )
    return error("Expected a JSON request.", 400);
  if (match[2] === "create" || match[2] === "join") {
    const key = request.headers.get("CF-Connecting-IP") ?? "local";
    if (!(await env.ROOM_ADMISSION.limit({ key })).success)
      return error("Wait a minute before trying another room.", 429);
  }
  const stub = env.RUN_ROOMS.get(env.RUN_ROOMS.idFromName(match[1]));
  return (await stub.fetch(
    request as unknown as WorkerRequest,
  )) as unknown as Response;
}

// All seat, lease and checkpoint decisions below are synchronous after the request
// body has been read. One SQLite-backed object serializes updates for one room.
export class RunRoom {
  constructor(private ctx: DurableObjectState) {}
  async alarm() {
    for (const ws of this.ctx.getWebSockets()) ws.close(1000, "Room expired");
    await this.ctx.storage.deleteAll();
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const action = url.pathname.split("/").at(-1);
    if (action === "signal") return this.signal(request);
    const reader = request.body?.getReader();
    if (!reader) return error("Missing room request.", 400);
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 16384) {
        await reader.cancel();
        return error("Room request too large.", 413);
      }
      chunks.push(part.value);
    }
    let body;
    try {
      body = JSON.parse(await new Blob(chunks as BlobPart[]).text());
    } catch {
      return error("Invalid room request.", 400);
    }
    if (
      !body ||
      !uuid(body.token) ||
      !uuid(body.instance) ||
      typeof body.build !== "string" ||
      body.build.length > 64
    )
      return error("Invalid room identity.", 400);
    const now = Date.now();
    const kv = this.ctx.storage.kv;
    let room = kv.get<Stored>("room");
    if (room && room.expires <= now)
      return error("This room has expired.", 410);
    const newSeat = (): Seat => ({
      token: body.token,
      instance: body.instance,
      signal: secret(),
    });
    const created = !room;
    if (!room) {
      if (action !== "create")
        return error("Room not found. Check the code.", 404);
      room = {
        build: body.build,
        expires: now + 7 * 86400_000,
        lease: now + LEASE_MS,
        host: "mage-1",
        epoch: 1,
        authority: 1,
        channel: secret(),
        seats: { "mage-1": newSeat() },
        saved: null,
        finished: false,
        revision: 0,
      };
    }
    if (room.build !== body.build)
      return error("Open the same game build on both devices.", 409);
    let seat = (Object.keys(room.seats) as Mage[]).find(
      (id) => room.seats[id]?.token === body.token,
    );
    if (!seat && action === "join" && !room.seats["mage-2"]) {
      seat = "mage-2";
      room.seats[seat] = newSeat();
    }
    if (!seat)
      return error(
        action === "create"
          ? "Room code in use. Create again."
          : "Use the saved seat to rejoin this room.",
        403,
      );
    const member = room.seats[seat]!;
    if (action === "sync" && member.instance !== body.instance)
      return error(
        "This seat is open in another tab. Rejoin to take it back.",
        403,
      );
    const takeover = seat !== room.host && room.lease <= now && !room.finished;
    // A resume request retries without rotating again if its first reply was lost.
    const reattach =
      member.instance !== body.instance ||
      (action === "resume" && body.epoch === room.epoch);
    if (reattach || takeover) {
      if (takeover || (seat === room.host && member.instance !== body.instance))
        room.authority++;
      if (takeover) room.host = seat;
      member.instance = body.instance;
      room.epoch++;
      room.channel = secret();
      room.revision = 0;
      for (const ws of this.ctx.getWebSockets()) {
        const sub = ws.deserializeAttachment() as Subscription;
        ws.serializeAttachment({ ...sub, topics: [], epoch: room.epoch });
      }
    }
    if (seat === room.host) {
      room.lease = now + LEASE_MS;
      if (
        action === "sync" &&
        body.epoch === room.epoch &&
        Number.isSafeInteger(body.revision) &&
        body.revision > room.revision
      ) {
        if (body.finished === true) {
          room.finished = true;
          room.saved = null;
        } else {
          const saved = body.saved as RunSave | undefined;
          if (
            !saved ||
            saved.checkpoint?.schema !== 1 ||
            saved.config?.scene !== "run" ||
            saved.checkpoint.actors?.length !== 2 ||
            !Number.isSafeInteger(saved.checkpoint.boundary)
          )
            return error("Invalid run checkpoint.", 400);
          room.saved = saved;
          room.finished = false;
        }
        room.revision = body.revision;
      }
    }
    if (created || seat === room.host || action !== "sync" || takeover)
      kv.put("room", room);
    if (created) await this.ctx.storage.setAlarm(room.expires);
    const ticket: RoomTicket = {
      seat,
      host: room.host,
      epoch: room.epoch,
      authority: room.authority,
      channel: room.channel,
      saved: body.epoch === room.epoch && action === "sync" ? null : room.saved,
      finished: room.finished,
    };
    const cookie =
      "rwSignal=" +
      member.signal +
      "; HttpOnly; SameSite=Strict; Path=" +
      url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1) +
      (url.protocol === "https:" ? "; Secure" : "");
    return reply(
      ticket,
      200,
      action === "sync" ? {} : { "Set-Cookie": cookie },
    );
  }
  private signal(request: Request) {
    const room = this.ctx.storage.kv.get<Stored>("room");
    const cookie = /(?:^|;\s*)rwSignal=([^;]+)/.exec(
      request.headers.get("Cookie") ?? "",
    )?.[1];
    if (
      !room ||
      room.expires <= Date.now() ||
      !Object.values(room.seats).some((s) => s.signal === cookie)
    )
      return error("Rejoin to signal.", 403);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return error("Expected WebSocket.", 400);
    if (
      this.ctx.getWebSockets().filter((ws) => ws.readyState === 1).length >= 6
    )
      return error("Too many signaling connections.", 429);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({
      epoch: room.epoch,
      topics: [],
      window: Date.now(),
      count: 0,
    } satisfies Subscription);
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
    } as ResponseInit);
  }
  webSocketMessage(ws: WorkerSocket, message: string | ArrayBuffer) {
    const a = ws.deserializeAttachment() as Subscription;
    if (typeof message !== "string" || message.length > 65536) {
      ws.close(1009, "Signaling limit");
      return;
    }
    if (Date.now() - a.window > 1000) {
      a.window = Date.now();
      a.count = 0;
    }
    if (++a.count > 100) {
      ws.close(1008, "Signaling rate limit");
      return;
    }
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (!msg || typeof msg.topic !== "string" || msg.topic.length > 256) return;
    if (
      msg.type === "subscribe" &&
      !a.topics.includes(msg.topic) &&
      a.topics.length < 16
    )
      a.topics.push(msg.topic);
    if (msg.type === "unsubscribe")
      a.topics = a.topics.filter((t) => t !== msg.topic);
    ws.serializeAttachment(a);
    if (msg.type !== "publish") return;
    const payload = JSON.stringify({ topic: msg.topic, payload: msg.payload });
    for (const peer of this.ctx.getWebSockets()) {
      const sub = peer.deserializeAttachment() as Subscription;
      if (
        peer.readyState === 1 &&
        sub.epoch === a.epoch &&
        sub.topics.includes(msg.topic)
      )
        peer.send(payload);
    }
  }
  webSocketClose(ws: WorkerSocket) {
    ws.close();
  }
}
