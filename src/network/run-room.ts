import { BUILD_ID } from "./protocol";
import { LEASE_MS, type RoomTicket, type RunSave } from "./room-contract";

type Credential = { code: string; token: string };
const key = "ruinweavers-run-seat-v1";
export function savedRoom(): Credential | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      value &&
      /^[A-Z2-9]{6}$/.test(value.code) &&
      typeof value.token === "string"
    )
      return value;
  } catch {
    /* No accessible saved seat. */
  }
}

const pageInstance = crypto.randomUUID();

export class RunConnection {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private sending = false;
  private lastContact = 0;
  private revision = 0;
  private acknowledged = 0;
  private fingerprint = "";
  private desired?: RunSave | null;
  ticket?: RoomTicket;
  constructor(
    readonly credential: Credential,
    private onTicket: (
      next: RoomTicket,
      previous?: RoomTicket,
    ) => Promise<void>,
    private onError: (message: string) => void,
  ) {}

  async open(action: "create" | "join" | "resume", priorEpoch = 0) {
    // Refuse to allocate a seat if the browser cannot retain its credential.
    localStorage.setItem(key + "-pending", JSON.stringify(this.credential));
    const started = performance.now();
    const ticket = await this.request(action, { epoch: priorEpoch });
    if (this.stopped) return;
    localStorage.setItem(key, JSON.stringify(this.credential));
    localStorage.removeItem(key + "-pending");
    this.lastContact = started;
    await this.adopt(ticket);
    this.schedule(0);
  }
  static forAdmission(code: string): Credential {
    try {
      const pending = JSON.parse(
        localStorage.getItem(key + "-pending") ?? "null",
      );
      if (pending?.code === code) return pending;
    } catch {
      /* Allocate a new credential. */
    }
    return { code, token: crypto.randomUUID() };
  }
  private async request(action: string, extra: object): Promise<RoomTicket> {
    const result = await fetch(
      "/api/rooms/" + this.credential.code + "/" + action,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: this.credential.token,
          instance: pageInstance,
          build: BUILD_ID,
          ...extra,
        }),
        signal: AbortSignal.timeout(6000),
      },
    );
    if (!result.headers.get("Content-Type")?.includes("application/json"))
      throw Error(
        "Hosted rooms require the game Worker. Choose Public Nostr to use direct-only room discovery on a static preview.",
      );
    const data = await result.json();
    if (!result.ok) {
      if ([403, 404, 409, 410].includes(result.status)) this.close();
      throw Error(data.error ?? "Room service unavailable.");
    }
    return data;
  }
  private async adopt(next: RoomTicket) {
    const previous = this.ticket;
    this.ticket = next;
    this.revision = this.acknowledged = 0;
    this.fingerprint = "";
    this.desired = undefined;
    await this.onTicket(next, previous);
  }
  save(value: RunSave | null) {
    if (this.stopped || this.ticket?.host !== this.ticket?.seat || !this.ticket)
      return false;
    const encoded = JSON.stringify(value);
    if (encoded !== this.fingerprint) {
      this.fingerprint = encoded;
      this.desired = value;
      this.revision++;
      if (!this.sending) this.schedule(0);
    }
    return this.acknowledged === this.revision;
  }
  get saveRevision() {
    return this.revision;
  }
  valid() {
    return (
      !this.stopped && performance.now() - this.lastContact < LEASE_MS - 3000
    );
  }
  private schedule(ms: number) {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = setTimeout(() => void this.sync(), ms);
  }
  private async sync() {
    if (!this.ticket || this.stopped || this.sending) return;
    this.sending = true;
    const revision = this.revision;
    const changed = revision > this.acknowledged;
    let delay = 4500;
    const started = performance.now();
    try {
      const next = await this.request("sync", {
        epoch: this.ticket.epoch,
        ...(changed
          ? { revision, saved: this.desired, finished: this.desired === null }
          : {}),
      });
      if (this.stopped) return;
      this.lastContact = started;
      if (this.ticket.epoch !== next.epoch) await this.adopt(next);
      else this.acknowledged = revision;
      if (this.revision !== this.acknowledged) delay = 0;
    } catch (e) {
      delay = 1500;
      if (this.stopped || !this.valid())
        this.onError(
          e instanceof Error ? e.message : "Reconnect the room service.",
        );
    } finally {
      this.sending = false;
      this.schedule(delay);
    }
  }
  close() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
