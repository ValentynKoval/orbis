/**
 * AIS from Fintraffic's Digitraffic (CC BY 4.0, no key): vessels heard by the
 * Finnish coastal stations, which cover the northern and central Baltic. The
 * only ship source since aisstream.io, the free global stream, closed on
 * 31 December 2026. Read by the ships route (lib/feeds/shipFeed) and the relay.
 */
import type { PositionUpdate, StaticUpdate } from "./ships";

const BASE = "https://meri.digitraffic.fi/api/ais/v1";
export const DIGITRAFFIC_LOCATIONS_URL = `${BASE}/locations`;
export const DIGITRAFFIC_VESSELS_URL = `${BASE}/vessels`;
/** Digitraffic asks callers to name themselves and requires gzip. */
export const DIGITRAFFIC_HEADERS = { "Digitraffic-User": "Orbis/1.0", "Accept-Encoding": "gzip" };

export interface DigitrafficLocations {
  features: {
    mmsi: number;
    geometry: { coordinates: [number, number] };
    properties: { sog?: number; cog?: number; heading?: number; timestampExternal: number };
  }[];
}

export interface DigitrafficVessel {
  mmsi: number;
  name?: string;
  callSign?: string;
  destination?: string;
  shipType?: number;
  imo?: number;
  referencePointA?: number;
  referencePointB?: number;
}

/** Positions; AIS "not available" values (91°/181°, 102.3 kn, 360°, 511°) are dropped or zeroed. */
export function digitrafficPositions(fc: DigitrafficLocations): PositionUpdate[] {
  const out: PositionUpdate[] = [];
  for (const f of fc.features) {
    const [lon, lat] = f.geometry.coordinates;
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) continue;
    const { sog = 0, cog = 0, heading = 511, timestampExternal } = f.properties;
    out.push({
      mmsi: f.mmsi,
      lat,
      lon,
      sog: sog < 102.3 ? sog : 0,
      cog: cog < 360 ? cog : 0,
      heading: heading < 360 ? heading : null,
      t: Math.floor(timestampExternal / 1000),
    });
  }
  return out;
}

export function digitrafficStatics(vessels: DigitrafficVessel[]): StaticUpdate[] {
  return vessels.map((v) => ({
    mmsi: v.mmsi,
    name: v.name?.trim() ?? "",
    callsign: v.callSign?.trim() ?? "",
    destination: v.destination?.trim() ?? "",
    type: v.shipType ?? 0,
    lengthM: (v.referencePointA ?? 0) + (v.referencePointB ?? 0),
    imo: v.imo ?? 0,
  }));
}
