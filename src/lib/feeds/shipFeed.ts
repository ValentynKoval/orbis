/**
 * Ships for the live routes, read straight from Digitraffic so they do not
 * depend on the relay. Each server instance keeps one store between requests
 * (that is where a vessel's track comes from) and refreshes it at most once a
 * minute; the CDN in front answers nearly every visitor.
 */
import { fetchUpstream } from "../http";
import {
  DIGITRAFFIC_HEADERS,
  DIGITRAFFIC_LOCATIONS_URL,
  DIGITRAFFIC_VESSELS_URL,
  digitrafficPositions,
  digitrafficStatics,
  type DigitrafficLocations,
  type DigitrafficVessel,
} from "./digitraffic";
import { ShipStore, type StaticUpdate } from "./ships";

const POSITIONS_EVERY_MS = 60_000;
/** Names, types and destinations change slowly. */
const STATICS_EVERY_MS = 30 * 60_000;

const store = new ShipStore();
let positionsAt = 0;
let staticsAt = 0;
/** Kept whole: a vessel first heard later still gets its name at once. */
let statics: StaticUpdate[] = [];
let refreshing: Promise<void> | null = null;

async function load<T>(url: string): Promise<T> {
  const res = await fetchUpstream(url, { headers: DIGITRAFFIC_HEADERS }, 10_000);
  return (await res.json()) as T;
}

async function refresh() {
  const now = Date.now();
  const [locations] = await Promise.all([
    load<DigitrafficLocations>(DIGITRAFFIC_LOCATIONS_URL),
    now - staticsAt > STATICS_EVERY_MS
      ? load<DigitrafficVessel[]>(DIGITRAFFIC_VESSELS_URL).then(
          (vessels) => {
            statics = digitrafficStatics(vessels);
            staticsAt = now;
          },
          // Positions are worth showing without names; the next refresh asks again.
          () => undefined,
        )
      : undefined,
  ]);
  store.apply({ positions: digitrafficPositions(locations), statics });
  positionsAt = now;
}

/** The current store. Rejects only when the source is down and nothing recent is held. */
export async function liveShips(): Promise<ShipStore> {
  if (Date.now() - positionsAt > POSITIONS_EVERY_MS) {
    refreshing ??= refresh().finally(() => (refreshing = null));
    try {
      await refreshing;
    } catch (err) {
      store.prune(Math.floor(Date.now() / 1000));
      if (store.size === 0) throw err;
    }
  }
  store.prune(Math.floor(Date.now() / 1000));
  return store;
}
