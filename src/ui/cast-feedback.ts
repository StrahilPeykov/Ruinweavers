import type { State } from "../simulation/types";

export class FirstSteamReadout {
  private cue?: { runId: string; text: string; until: number };

  text(s: State, viewer: string, now: number): string {
    if (!s.run || !s.run.steamDiscovered) {
      this.cue = undefined;
      return "";
    }
    if (this.cue?.runId !== s.run.id) {
      const sources = s.events.find((event) => event.firstSteam)?.firstSteam;
      if (!sources) return "";
      let text = "Steam · Heat + moisture";
      if (s.party && sources.heat && sources.moisture &&
          s.actors[sources.heat] && s.actors[sources.moisture]) {
        if (sources.heat === sources.moisture) {
          const who = sources.heat === viewer ? "You" : "Your partner";
          text = `Steam · ${who} supplied heat and moisture`;
        } else {
          text = sources.heat === viewer
            ? "Steam · Your heat + your partner’s moisture"
            : "Steam · Your moisture + your partner’s heat";
        }
      }
      this.cue = { runId: s.run.id, text, until: now + 4 };
    }
    return now < this.cue.until ? this.cue.text : "";
  }
}

export function localCastFeedback(s: State, actorId: string) {
  const rejected = s.events
    .filter(
      (e) =>
        e.type === "rejected" && e.source === actorId && s.time - e.time < 0.65,
    )
    .at(-1);
  if (rejected) return rejected.target;
  if (s.actors[actorId]?.bufferedCast) return "Secondary buffered";
  return undefined;
}
