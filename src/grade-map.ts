import { sampleAtDistance } from './distances.ts';
import { GRADE_WINDOW } from './elevation.ts';
import type { Coord, Sample } from './graph.ts';

export type GradeBand = 'unknown' | 'downhill' | 'easy' | 'moderate' | 'steep';
export const gradeColors: Record<GradeBand, string> = {
  unknown: '#6f7485', downhill: '#237879', easy: '#45804a', moderate: '#ae6423', steep: '#ad3c49'
};

export function gradeSegments(samples: readonly Sample[]) {
  const sections: { band: GradeBand; coords: Coord[] }[] = [];
  if (samples.length < 2) return sections;
  const left = samples[0].m, right = samples[samples.length - 1].m;
  let low = 0, high = 0;
  const missing = new Uint32Array(samples.length + 1);
  for (let i = 0; i < samples.length; i++) missing[i + 1] = missing[i] + (samples[i].z === null ? 1 : 0);
  for (let i = 1; i < samples.length; i++) {
    const midpoint = (samples[i - 1].m + samples[i].m) / 2;
    const a = Math.max(left, midpoint - GRADE_WINDOW / 2), b = Math.min(right, midpoint + GRADE_WINDOW / 2);
    while (samples[low]?.m < a) low++;
    while (samples[high]?.m <= b) high++;
    const z1 = sampleAtDistance(samples, a)?.z;
    const z2 = sampleAtDistance(samples, b)?.z;
    let band: GradeBand = 'unknown';
    if (z1 != null && z2 != null && b > a && missing[high] === missing[low]) {
      const ratio = (z2 - z1) * 100 / (b - a);
      band = ratio < -1 ? 'downhill' : ratio < 5 ? 'easy' : ratio < 10 ? 'moderate' : 'steep';
    }
    const current = sections.at(-1);
    if (current?.band === band) current.coords.push(samples[i].coord);
    else sections.push({ band, coords: [samples[i - 1].coord, samples[i].coord] });
  }
  return sections;
}
