import { afterEach, expect, it, vi } from "vitest";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { RunRoom } from "../../run-room";
import { LEASE_MS } from "../../src/network/room-contract";

afterEach(() => vi.useRealTimers());
it("fences an expired host, keeps both seats and rejects older checkpoint revisions", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const records = new Map<string, unknown>();
  const kv = {
    get: (key: string) => structuredClone(records.get(key)),
    put: (key: string, value: unknown) =>
      records.set(key, structuredClone(value)),
  };
  const ctx = { storage: { kv, setAlarm: vi.fn() }, getWebSockets: () => [] };
  const room = new RunRoom(ctx as unknown as DurableObjectState);
  const member = () => ({
    token: crypto.randomUUID(),
    instance: crypto.randomUUID(),
    build: "test",
  });
  const a = member(),
    b = member();
  const send = (who: typeof a, action: string, extra = {}) =>
    room.fetch(
      new Request("https://game/" + action, {
        method: "POST",
        body: JSON.stringify({ ...who, ...extra }),
      }),
    );
  const snapshot = (boundary: number) => ({
    checkpoint: { schema: 1, boundary, actors: [{}, {}] },
    config: { scene: "run" },
  });
  const first = await (await send(a, "create")).json();
  await send(b, "join");
  expect((await send(member(), "join")).status).toBe(403);
  const epoch = first.epoch;
  await send(a, "sync", { epoch, revision: 3, saved: snapshot(3) });
  await send(a, "sync", { epoch, revision: 2, saved: snapshot(2) });
  vi.advanceTimersByTime(LEASE_MS + 1);
  const promoted = await (await send(b, "sync", { epoch })).json();
  expect(promoted.host).toBe("mage-2");
  expect(promoted.saved.checkpoint.boundary).toBe(3);
  expect(promoted.channel).not.toBe(first.channel);
  await send(a, "sync", { epoch, revision: 4, saved: snapshot(99) });
  const returned = await (
    await send({ ...a, instance: crypto.randomUUID() }, "resume")
  ).json();
  expect(returned.seat).toBe("mage-1");
  expect(returned.host).toBe("mage-2");
  expect(returned.saved.checkpoint.boundary).toBe(3);
  expect((await send(a, "sync", { epoch: returned.epoch })).status).toBe(403);
  await send(b, "sync", { epoch: returned.epoch, revision: 1, finished: true });
  const finished = await (
    await send(b, "resume", { epoch: returned.epoch })
  ).json();
  expect(finished.finished).toBe(true);
  expect(finished.saved).toBeNull();
});
