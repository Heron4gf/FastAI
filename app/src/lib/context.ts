import { core } from "./api";

/**
 * Local weather, written into the system prompt instead of being a tool: a small model should not spend a tool call
 * (and a second pass over the whole prompt) on something the app can simply tell it.
 *
 * The place comes from the time zone (Europe/Zurich → Zurich), so nothing about the user leaves the computer beyond
 * a city name sent to Open-Meteo, and only when web access is on. The text is cached per chat stamp: the system
 * prompt must not change between turns, or the engine re-reads the whole chat.
 */
let cache: { stamp: number; text: string } | null = null;
let pending: { stamp: number; done: Promise<void> } | null = null;

export function localPlace(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  const city = tz.split("/").pop() ?? "";
  return tz.includes("/") ? city.replace(/_/g, " ") : "";
}

/** The weather line for this stamp if it is already known; empty otherwise. Synchronous, for the read-ahead. */
export function weatherLine(stamp: number): string {
  return cache?.stamp === stamp ? cache.text : "";
}

/** Fetches the weather for this stamp once (at most `waitMs`), so weatherLine() returns it. Failures leave it out. */
export async function loadWeather(stamp: number, enabled: boolean, waitMs = 3000): Promise<void> {
  if (!enabled || cache?.stamp === stamp) return;
  const place = localPlace();
  if (!place) return;
  if (pending?.stamp !== stamp) {
    const done = core
      .weather(place)
      .then((raw) => {
        if (raw.startsWith("Weather lookup failed")) return;
        // "Weather for Zurich, Switzerland (Open-Meteo …)" / "Now (…): …" / today / next days
        const [head, now, today] = raw.split("\n");
        const where = head.replace(/^Weather for /, "").replace(/\s*\(.*$/, "");
        cache = { stamp, text: `\nWeather in ${where} (approximate, from the time zone): ${now?.replace(/^Now \([^)]*\): /, "now ")}; ${today ?? ""}.` };
      })
      .catch(() => {});
    pending = { stamp, done };
  }
  await Promise.race([pending.done, new Promise((r) => setTimeout(r, waitMs))]);
}

/** The system prompt with the cached weather appended (date and time are filled in by toChatMessages). */
export const withContext = (system: string, stamp: number) => (system.trim() ? system + weatherLine(stamp) : system);
