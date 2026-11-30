import { createServer } from "vite";
import { createWsRelayServer } from "@trystero-p2p/ws-relay/server";
import { unstable_dev } from "wrangler";

const rooms = await unstable_dev("worker.ts", {
  config: "wrangler.jsonc",
  ip: "127.0.0.1",
  port: 4175,
  local: true,
  persist: true,
  experimental: { disableExperimentalWarning: true, watch: false },
});
const relay = createWsRelayServer({ host: "127.0.0.1", port: 4174 });
await relay.ready;
const server = await createServer({
  server: {
    proxy: {
      "/api/rooms/": { target: "http://127.0.0.1:4175", ws: true },
      "/api/turn": { target: "http://127.0.0.1:4175" },
    },
  },
});
await server.listen();
server.printUrls();
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, async () => {
    await server.close();
    await relay.close();
    await rooms.stop();
    process.exit(0);
  });
