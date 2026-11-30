import type { RunCheckpoint } from "../simulation/checkpoint";
import type { Config } from "../experiments/config";

export type Mage = "mage-1" | "mage-2";
export type RunSave = { checkpoint: RunCheckpoint; config: Config };
export interface RoomTicket {
  seat: Mage;
  host: Mage;
  epoch: number;
  authority: number;
  channel: string;
  saved: RunSave | null;
  finished: boolean;
}
export const LEASE_MS = 20_000;
