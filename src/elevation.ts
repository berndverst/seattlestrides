import { interpolate, type Profile, type Sample } from './graph.ts';

export const GRADE_WINDOW = 60;
export const MINOR_DIP = 6;

export function elevationProfile(raw: Sample[]): Profile {
  let maxGrade = 0, maxClimb = 0, gain = 0, loss = 0;
  const samples = raw.map((p) => ({ ...p, z: p.z === null || p.z === undefined ? null : p.z }));
  const complete = samples.length > 1 && samples.every(({ z }) => z !== null);
  for (let i = 0; i < samples.length;) {
    if (samples[i].z === null) { i++; continue; }
    let end = i + 1;
    while (end < samples.length && samples[end].z !== null) end++;
    const section = samples.slice(i, end);
    if (section.length < 2) { i = end; continue; }
    const left = section[0].m, right = section[section.length - 1].m;
    const at = (data: Sample[], d: number) => {
      let a = 0, b = data.length - 1;
      while (b - a > 1) {
        const k = (a + b) >>> 1;
        if (data[k].m <= d) a = k; else b = k;
      }
      const f = data[b].m > data[a].m ? (d - data[a].m) / (data[b].m - data[a].m) : 0;
      return { m: d, z: data[a].z! + (data[b].z! - data[a].z!) * f, coord: interpolate(data[a].coord, data[b].coord, f) };
    };
    const distances = new Set([left, right, ...section.map((p) => p.m)]);
    for (let d = left + 10; d < right; d += 10) distances.add(d);
    const ds = [...distances].sort((a, b) => a - b);
    const smooth = ds.map((d) => ({
      ...at(section, d),
      z: (at(section, Math.max(left, d - 10)).z + 2 * at(section, d).z + at(section, Math.min(right, d + 10)).z) / 4
    }));
    for (let j = i; j < end; j++) samples[j].z = at(smooth, samples[j].m).z;
    let low = smooth[0].z, peak = low;
    // Include each piecewise-linear breakpoint at either end of the rolling window.
    const window = Math.min(GRADE_WINDOW, right - left);
    if (window > .1) {
      for (const start of new Set([left, right - window, ...ds, ...ds.map((d) => d - window)])) {
        if (start < left - 1e-6 || start + window > right + 1e-6) continue;
        maxGrade = Math.max(maxGrade, (at(smooth, start + window).z - at(smooth, start).z) * 100 / window);
      }
    }
    for (let j = 1; j < smooth.length; j++) {
      const z = smooth[j].z, h = z - smooth[j - 1].z;
      gain += Math.max(h, 0); loss += Math.max(-h, 0);
      if (peak - z >= MINOR_DIP) { low = z; peak = z; }
      low = Math.min(low, z); peak = Math.max(peak, z);
      maxClimb = Math.max(maxClimb, peak - low);
    }
    i = end;
  }
  return { samples, gain, loss, maxGrade, maxClimb, complete };
}

export function meetsCaps(profile: Profile, grade?: number, climb?: number) {
  if (grade === undefined && climb === undefined) return true;
  return profile.complete && (grade === undefined || profile.maxGrade <= grade + 1e-8)
    && (climb === undefined || profile.maxClimb <= climb + 1e-8);
}
