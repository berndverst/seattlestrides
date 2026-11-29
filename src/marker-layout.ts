export type ScreenBox = { left: number; top: number; right: number; bottom: number };
type XY = { x: number; y: number };

const offsets = [
  [0, -6], [0, -29], [29, -7], [-29, -7], [29, -30], [-29, -30], [0, 25],
  [34, 22], [-34, 22], [0, -52], [51, -12], [-51, -12], [51, 24], [-51, 24]
] as const;
const overlaps = (a: ScreenBox, b: ScreenBox) => a.left < b.right + 3 && a.right > b.left - 3
  && a.top < b.bottom + 3 && a.bottom > b.top - 3;

export function placeDistanceLabel(anchor: XY, text: string, view: XY, occupied: ScreenBox[]) {
  const width = Math.max(28, text.length * 7.1 + 10), height = 21;
  for (const [dx, dy] of offsets) {
    const frame = { left: anchor.x + dx - width / 2, right: anchor.x + dx + width / 2,
      top: anchor.y + dy - height, bottom: anchor.y + dy };
    if (frame.left < 4 || frame.right > view.x - 4 || frame.top < 4 || frame.bottom > view.y - 4
        || occupied.some((box) => overlaps(frame, box))) continue;
    occupied.push(frame);
    return [dx, dy] as [number, number];
  }
  return [0, -6] as [number, number];
}
