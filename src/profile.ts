import { MILE } from './distances.ts';

const speed = /^(\d{1,2}):([0-5]\d)$/;
export function paceSeconds(input: string) {
  const found = speed.exec(input.trim());
  if (!found) return;
  const value = Number(found[1]) * 60 + Number(found[2]);
  return value >= 120 && value <= 3600 ? value : undefined;
}

export function runDuration(meters: number, secondsPer: number, unit: 'mi' | 'km') {
  if (!Number.isFinite(meters) || !Number.isFinite(secondsPer) || meters < 0 || secondsPer <= 0) return;
  return Math.round(meters / (unit === 'mi' ? MILE : 1000) * secondsPer);
}

export function durationLabel(seconds: number) {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
  const end = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${end}` : `${m}:${end}`;
}
