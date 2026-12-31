import { COORD_SCALE, shipKind, type ShipDetail, type ShipSnapshot } from "./live";

/** A vessel not heard from in this long is dropped from the map. */
const STALE_S = 3600;
/** Track points are sampled at most this often… */
const TRACK_STEP_S = 150;
/** …and at most this many are kept (~4 h). */
const TRACK_POINTS = 96;

interface Vessel {
  mmsi: number;
  lat: number;
  lon: number;
  sog: number;
  cog: number;
  heading: number | null;
  /** Unix seconds of the last position. */
  t: number;
  name: string;
  callsign: string;
  destination: string;
  type: number;
  lengthM: number;
  imo: number;
  /** Flat [t, lat, lon, …]. */
  track: number[];
}

export interface PositionUpdate {
  mmsi: number;
  lat: number;
  lon: number;
  sog: number;
  cog: number;
  heading: number | null;
  t: number;
  name?: string;
}

export interface ShipUpdates {
  positions: PositionUpdate[];
  statics: StaticUpdate[];
}

export interface StaticUpdate {
  mmsi: number;
  name: string;
  callsign: string;
  destination: string;
  type: number;
  lengthM: number;
  imo: number;
}

export class ShipStore {
  private vessels = new Map<number, Vessel>();

  get size() {
    return this.vessels.size;
  }

  private vessel(mmsi: number): Vessel {
    let v = this.vessels.get(mmsi);
    if (!v) {
      v = { mmsi, lat: 0, lon: 0, sog: 0, cog: 0, heading: null, t: 0, name: "", callsign: "", destination: "", type: 0, lengthM: 0, imo: 0, track: [] };
      this.vessels.set(mmsi, v);
    }
    return v;
  }

  position(u: PositionUpdate) {
    const v = this.vessel(u.mmsi);
    if (u.t < v.t) return;
    v.lat = u.lat;
    v.lon = u.lon;
    v.sog = u.sog;
    v.cog = u.cog;
    v.heading = u.heading;
    v.t = u.t;
    if (u.name && !v.name) v.name = u.name;
    const n = v.track.length;
    if (n === 0 || u.t - v.track[n - 3] >= TRACK_STEP_S) {
      v.track.push(u.t, Math.round(u.lat * COORD_SCALE) / COORD_SCALE, Math.round(u.lon * COORD_SCALE) / COORD_SCALE);
      if (v.track.length > TRACK_POINTS * 3) v.track.splice(0, v.track.length - TRACK_POINTS * 3);
    }
  }

  static(u: StaticUpdate) {
    const v = this.vessel(u.mmsi);
    if (u.name) v.name = u.name;
    v.callsign = u.callsign || v.callsign;
    v.destination = u.destination || v.destination;
    v.type = u.type || v.type;
    v.lengthM = u.lengthM || v.lengthM;
    v.imo = u.imo || v.imo;
  }

  prune(nowS: number) {
    for (const [mmsi, v] of this.vessels) {
      if (nowS - v.t > STALE_S) this.vessels.delete(mmsi);
    }
  }

  snapshot(nowMs: number): ShipSnapshot {
    const nowS = Math.floor(nowMs / 1000);
    const snap: ShipSnapshot = { t: nowMs, ids: [], lat: [], lon: [], sog: [], cog: [], kind: [], age: [] };
    for (const v of this.vessels.values()) {
      if (!v.t || nowS - v.t > STALE_S) continue;
      snap.ids.push(v.mmsi);
      snap.lat.push(Math.round(v.lat * COORD_SCALE));
      snap.lon.push(Math.round(v.lon * COORD_SCALE));
      snap.sog.push(Math.round(v.sog * 10));
      snap.cog.push(Math.round(v.cog * 10));
      snap.kind.push(shipKind(v.type));
      snap.age.push(Math.max(0, nowS - v.t));
    }
    return snap;
  }

  apply(u: ShipUpdates) {
    for (const p of u.positions) this.position(p);
    for (const s of u.statics) this.static(s);
  }

  names(): { ids: number[]; names: string[] } {
    const ids: number[] = [];
    const names: string[] = [];
    for (const v of this.vessels.values()) {
      if (!v.name || !v.t) continue;
      ids.push(v.mmsi);
      names.push(v.name);
    }
    return { ids, names };
  }

  detail(mmsi: number): ShipDetail | null {
    const v = this.vessels.get(mmsi);
    if (!v || !v.t) return null;
    return {
      mmsi: v.mmsi,
      name: v.name,
      callsign: v.callsign,
      destination: v.destination,
      kind: shipKind(v.type),
      type: v.type,
      lengthM: v.lengthM,
      imo: v.imo,
      lat: v.lat,
      lon: v.lon,
      sog: v.sog,
      cog: v.cog,
      heading: v.heading,
      t: v.t,
      track: v.track,
    };
  }

}
