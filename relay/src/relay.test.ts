import { describe, expect, it } from "vitest";
import { buildPlaneSnapshot } from "../../src/lib/feeds/adsb";
import { ShipKind, shipKind } from "../../src/lib/feeds/live";
import { digitrafficPositions, digitrafficStatics } from "../../src/lib/feeds/digitraffic";
import { ShipStore } from "../../src/lib/feeds/ships";

describe("adsb.lol snapshot", () => {
  it("converts units, flags emergencies and drops stale or anonymous aircraft", () => {
    const snap = buildPlaneSnapshot(1000, [
      { hex: "508035", flight: "PS751  ", r: "UR-PSR", t: "B738", lat: 50.4, lon: 30.5, alt_baro: 35000, gs: 450, track: 270.5, baro_rate: -1000, seen_pos: 1.2, squawk: "7700", category: "A3" },
      { hex: "4b1805", lat: 47, lon: 8, alt_baro: "ground", gs: 3, seen_pos: 0 },
      { hex: "abc123", lat: 1, lon: 1, seen_pos: 500 },
      { hex: "~0a1b2c", lat: 1, lon: 1, seen_pos: 1 },
    ]);
    expect(snap.ids).toEqual(["508035", "4b1805"]);
    expect(snap.callsign[0]).toBe("PS751");
    expect(snap.alt[0]).toBe(10668);
    expect(snap.spd[0]).toBe(2315);
    expect(snap.trk[0]).toBe(2705);
    expect(snap.vr[0]).toBe(-51);
    expect(snap.emg).toEqual([1, 0]);
    expect(snap.gnd).toEqual([0, 1]);
    expect(snap.alt[1]).toBe(0);
  });
});

describe("AIS", () => {
  const fix = (mmsi: number, lat: number, time: string, extra = {}) =>
    digitrafficPositions({
      features: [{ mmsi, geometry: { coordinates: [23.6, lat] }, properties: { sog: 12.3, cog: 231.4, heading: 511, timestampExternal: Date.parse(time), ...extra } }],
    });

  it("reads Digitraffic positions and treats the AIS 'not available' values as unknown", () => {
    const [p] = fix(230000037, 59.9, "2026-12-31T08:00:50.400Z");
    expect(p).toEqual({ mmsi: 230000037, lat: 59.9, lon: 23.6, sog: 12.3, cog: 231.4, heading: null, t: Date.UTC(2026, 11, 31, 8, 0, 50) / 1000 });
    expect(fix(1, 59, "2026-12-31T08:00:00Z", { sog: 102.3, cog: 360, heading: 90 })[0]).toMatchObject({ sog: 0, cog: 0, heading: 90 });
    expect(fix(1, 91, "2026-12-31T08:00:00Z")).toEqual([]);
  });

  it("keeps the newest fix, samples a track and maps ship types", () => {
    const store = new ShipStore();
    for (const p of [
      ...fix(7, 58, "2026-12-31T08:00:00Z"),
      ...fix(7, 59, "2026-12-31T08:01:00Z"),
      ...fix(7, 60, "2026-12-31T08:05:00Z"),
      ...fix(7, 57, "2026-12-31T07:00:00Z"),
    ])
      store.position(p);
    for (const s of digitrafficStatics([{ mmsi: 7, name: "FINNMAID ", callSign: "OJMI", destination: "DE TRV", shipType: 71, imo: 9319466, referencePointA: 190, referencePointB: 28 }])) store.static(s);
    const d = store.detail(7)!;
    expect(d.lat).toBe(60);
    expect(d.track.length / 3).toBe(2);
    expect(d.kind).toBe(ShipKind.Cargo);
    expect(d.lengthM).toBe(218);
    const snap = store.snapshot(Date.UTC(2026, 11, 31, 8, 6));
    expect(snap.ids).toEqual([7]);
    expect(snap.age).toEqual([60]);
    expect(store.names()).toEqual({ ids: [7], names: ["FINNMAID"] });
  });

  it("groups AIS type codes", () => {
    expect([shipKind(84), shipKind(60), shipKind(30), shipKind(37), shipKind(52), shipKind(0)]).toEqual([
      ShipKind.Tanker,
      ShipKind.Passenger,
      ShipKind.Fishing,
      ShipKind.Leisure,
      ShipKind.Service,
      ShipKind.Other,
    ]);
  });
});
