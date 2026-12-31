import { DurableObject } from "cloudflare:workers";
import { ADSB_ALL_URL, buildPlaneSnapshot, type AdsbAircraft } from "../../src/lib/feeds/adsb";
import type { PlaneSnapshot, PlaneTrack } from "../../src/lib/feeds/live";
import { FRAME_EVERY_S, History, planeFrame, shipFrame, type FrameKind } from "./history";
import { ShipStore } from "../../src/lib/feeds/ships";
import {
  DIGITRAFFIC_HEADERS,
  DIGITRAFFIC_LOCATIONS_URL,
  DIGITRAFFIC_VESSELS_URL,
  digitrafficPositions,
  digitrafficStatics,
  type DigitrafficLocations,
  type DigitrafficVessel,
} from "../../src/lib/feeds/digitraffic";

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
  RELAY_TOKEN: string;
  /**
   * adsb.lol key (www.adsb.lol/request). Since late October 2026 re-api answers 401 "api key required"
   * without one; it goes in the `x-api-key` header. Keep the poll at or below twice a minute.
   */
  ADSB_API_KEY?: string;
}

/** One aircraft list every 90 s: fresh enough with client-side extrapolation, gentle on adsb.lol. */
const POLL_MS = 90_000;
const DIGITRAFFIC_META_MS = 30 * 60_000;
const QUOTA_PER_VISITOR = 15;
const QUOTA_TOTAL = 300;
const PLANE_TRACK_POINTS = 48;
const PLANE_STALE_S = 20 * 60;
/**
 * The single always-on relay object: polls adsb.lol and Digitraffic (ships) on
 * an alarm, and serves compact snapshots.
 */
export class Hub extends DurableObject<Env> {
  private ships = new ShipStore();
  private planes: PlaneSnapshot | null = null;
  private planesJson = "";
  private planeTracks = new Map<string, number[]>();
  private shipsJson = "";
  private shipsJsonAt = 0;
  private lastMeta = 0;
  private history: History;
  private stats = { startedAt: Date.now(), planeErrors: 0, planeError: "", lastPoll: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.history = new History(ctx.storage.sql);
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + 1000);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const json = (body: string, status = 200) =>
      new Response(body, { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

    if (path === "/planes") {
      if (!this.planesJson) await this.pollAircraft();
      return this.planesJson ? json(this.planesJson) : json('{"error":"no data yet"}', 503);
    }
    const planeTrack = path.match(/^\/planes\/([0-9a-f]{6})\/track$/);
    if (planeTrack) {
      const body: PlaneTrack = { id: planeTrack[1], track: this.planeTracks.get(planeTrack[1]) ?? [] };
      return json(JSON.stringify(body));
    }
    if (path === "/ships") {
      const now = Date.now();
      if (now - this.shipsJsonAt > 10_000) {
        this.shipsJson = JSON.stringify(this.ships.snapshot(now));
        this.shipsJsonAt = now;
      }
      return json(this.shipsJson);
    }
    if (path === "/ships/names") return json(JSON.stringify(this.ships.names()));
    const ship = path.match(/^\/ships\/(\d{6,9})$/);
    if (ship) {
      const detail = this.ships.detail(Number(ship[1]));
      return detail ? json(JSON.stringify(detail)) : json('{"error":"unknown vessel"}', 404);
    }
    const quota = path.match(/^\/quota\/([0-9a-f]{16,64})$/);
    if (quota) return json(JSON.stringify(this.takeQuota(quota[1])));
    if (path === "/history") return json(JSON.stringify(this.history.index()));
    const frame = path.match(/^\/history\/(planes|ships)\/(\d+)$/);
    if (frame) {
      const body = this.history.frame(frame[1] as FrameKind, Number(frame[2]));
      if (!body) return json('{"error":"no such frame"}', 404);
      return new Response(body, {
        headers: { "Content-Type": "application/json; charset=utf-8", "Content-Encoding": "gzip" },
        encodeBody: "manual",
      });
    }
    if (path === "/health") {
      return json(JSON.stringify({ ...this.stats, ships: this.ships.size, planes: this.planes?.ids.length ?? 0 }));
    }
    return json('{"error":"not found"}', 404);
  }

  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + POLL_MS);
    await Promise.allSettled([this.pollAircraft(), this.pollDigitraffic()]);
    const nowS = Math.floor(Date.now() / 1000);
    this.ships.prune(nowS);
    await this.recordHistory(nowS).catch((err) => console.error("history", err instanceof Error ? err.message : err));
  }

  /**
   * Daily question allowance for the AI analyst, shared by every Vercel
   * instance: per visitor (hashed IP) and in total, so the free Gemini quota
   * cannot be exhausted by one person.
   */
  private quotaDay = "";
  private quotaUsed = new Map<string, number>();
  private quotaTotal = 0;

  private takeQuota(visitor: string): { ok: boolean; left: number } {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.quotaDay) {
      this.quotaDay = day;
      this.quotaUsed.clear();
      this.quotaTotal = 0;
    }
    const used = this.quotaUsed.get(visitor) ?? 0;
    if (used >= QUOTA_PER_VISITOR || this.quotaTotal >= QUOTA_TOTAL) return { ok: false, left: 0 };
    this.quotaUsed.set(visitor, used + 1);
    this.quotaTotal++;
    return { ok: true, left: QUOTA_PER_VISITOR - used - 1 };
  }

  /** Keyframes for the replay timeline, aligned to 5-minute boundaries. */
  private async recordHistory(nowS: number) {
    const slot = nowS - (nowS % FRAME_EVERY_S);
    if (this.planes && this.history.latest("planes") < slot) await this.history.record("planes", slot, planeFrame(this.planes));
    // Right after a restart the ship map is still filling up; a partial frame would make the replay flicker.
    if (this.ships.size > 200 && this.history.latest("ships") < slot) {
      await this.history.record("ships", slot, shipFrame(this.ships.snapshot(Date.now())));
    }
  }

  private async pollAircraft() {
    try {
      const key = this.env.ADSB_API_KEY?.trim();
      const res = await fetch(ADSB_ALL_URL, {
        headers: {
          "User-Agent": "Orbis/1.0 (+https://github.com/ValentynKoval/orbis)",
          "Accept-Encoding": "gzip",
          ...(key ? { "x-api-key": key } : {}),
        },
        signal: AbortSignal.timeout(40_000),
      });
      if (!res.ok) throw new Error(`adsb.lol responded ${res.status}${res.status === 401 && !key ? " (ADSB_API_KEY is not set)" : ""}`);
      const data = (await res.json()) as { now: number; aircraft: AdsbAircraft[] };
      this.planes = buildPlaneSnapshot(data.now, data.aircraft);
      this.planesJson = JSON.stringify(this.planes);
      this.stats.lastPoll = Date.now();
      this.recordPlaneTracks(this.planes);
    } catch (err) {
      this.stats.planeErrors++;
      this.stats.planeError = err instanceof Error ? err.message : String(err);
      console.error("aircraft", this.stats.planeError);
    }
  }

  private recordPlaneTracks(snap: PlaneSnapshot) {
    const t = Math.floor(snap.t / 1000);
    for (let i = 0; i < snap.ids.length; i++) {
      if (snap.gnd[i]) continue;
      let track = this.planeTracks.get(snap.ids[i]);
      if (!track) this.planeTracks.set(snap.ids[i], (track = []));
      track.push(t - snap.age[i], snap.lat[i] / 1e4, snap.lon[i] / 1e4, snap.alt[i]);
      if (track.length > PLANE_TRACK_POINTS * 4) track.splice(0, track.length - PLANE_TRACK_POINTS * 4);
    }
    for (const [id, track] of this.planeTracks) {
      if (t - track[track.length - 4] > PLANE_STALE_S) this.planeTracks.delete(id);
    }
  }

  private async pollDigitraffic() {
    try {
      const now = Date.now();
      if (now - this.lastMeta > DIGITRAFFIC_META_MS) {
        const res = await fetch(DIGITRAFFIC_VESSELS_URL, { headers: DIGITRAFFIC_HEADERS });
        if (res.ok) {
          for (const s of digitrafficStatics((await res.json()) as DigitrafficVessel[])) this.ships.static(s);
          this.lastMeta = now;
        }
      }
      const res = await fetch(DIGITRAFFIC_LOCATIONS_URL, { headers: DIGITRAFFIC_HEADERS });
      if (!res.ok) return;
      for (const p of digitrafficPositions((await res.json()) as DigitrafficLocations)) this.ships.position(p);
    } catch (err) {
      console.error("digitraffic", err instanceof Error ? err.message : err);
    }
  }
}
