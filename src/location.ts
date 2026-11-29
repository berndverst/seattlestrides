import type { Coord } from './graph.ts';

type Environment = {
  secure: boolean;
  allowed?: boolean;
  source?: Pick<Geolocation, 'getCurrentPosition'>;
};
type Result = { coord: Coord } | { error: string };
const fallback = 'Use local search or set the pin on the map.';
const denied = `Location permission was denied or blocked. Check this site's browser permissions. ${fallback}`;
const unavailable = `Your current location is unavailable. ${fallback}`;

export class PointLocations {
  private readonly pending = new Map<string, symbol>();

  cancel(id: string) { this.pending.delete(id); }
  cancelAll() { this.pending.clear(); }
  isPending(id: string) { return this.pending.has(id); }

  request(id: string, { secure, allowed, source }: Environment, done: (result: Result) => void) {
    const token = Symbol(id);
    this.pending.set(id, token);
    const finish = (result: Result) => {
      if (this.pending.get(id) !== token) return;
      this.pending.delete(id);
      done(result);
    };
    if (!secure) {
      finish({ error: `Current location requires HTTPS or localhost on this device. ${fallback}` });
      return;
    }
    if (allowed === false) {
      finish({ error: `This page is not allowed to use location. ${fallback}` });
      return;
    }
    if (!source) {
      finish({ error: `This browser does not support current location. ${fallback}` });
      return;
    }
    try {
      source.getCurrentPosition(({ coords: { longitude, latitude } }) => {
        if (!Number.isFinite(longitude) || !Number.isFinite(latitude) || Math.abs(longitude) > 180 || Math.abs(latitude) > 90) {
          finish({ error: unavailable });
          return;
        }
        finish({ coord: [longitude, latitude] });
      }, ({ code }) => finish({ error: code === 1 ? denied : code === 3
        ? `Getting your location timed out. Try again or set the pin manually.` : unavailable }), { timeout: 9000, maximumAge: 0 });
    } catch (error) {
      finish({ error: error instanceof DOMException && (error.name === 'SecurityError' || error.name === 'NotAllowedError') ? denied : unavailable });
    }
  }
}
