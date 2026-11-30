// How a coworker's look is drawn. The body shapes, the eyes painted on a
// sphere and the sixteen expressions are ported from bloub by Jérémy Perret
// (MIT, commit b4bb3c1; see THIRD_PARTY_NOTICES.md). Coordinates: the body
// has radius RADIUS around 0,0 in a 100 by 100 view, y pointing down.
import type { Appearance, Expression, Look, Shape } from "./contract.js";

export const AVATAR_VIEW_BOX = "-50 -50 100 100";
const RADIUS = 42;
const TAU = Math.PI * 2;
const SAMPLES = 64;
const ANGLES = Array.from({ length: SAMPLES }, (_, i) => (i / SAMPLES) * TAU);
const COS = ANGLES.map(Math.cos);
const SIN = ANGLES.map(Math.sin);
const r2 = (value: number) => Math.round(value * 100) / 100;

interface Point {
  x: number;
  y: number;
}

// A shape is its radius in each of SAMPLES directions, 1 being a circle's.
function normalized(radii: number[], max: number): number[] {
  const peak = Math.max(...radii);
  return radii.map((radius) => (radius * max) / peak);
}

function superellipse(power: number): number[] {
  return ANGLES.map(
    (_, i) => (Math.abs(COS[i]!) ** power + Math.abs(SIN[i]!) ** power) ** (-1 / power),
  );
}

// The farthest crossing of each direction with any of the circles.
function unionOfCircles(circles: readonly { x: number; y: number; r: number }[]): number[] {
  return ANGLES.map((_, i) => {
    let best = 0;
    for (const circle of circles) {
      const along = COS[i]! * circle.x + SIN[i]! * circle.y;
      const disc = along * along - (circle.x ** 2 + circle.y ** 2 - circle.r ** 2);
      if (disc >= 0) best = Math.max(best, along + Math.sqrt(disc));
    }
    return best;
  });
}

// Casts a ray from the centre in each direction to the polygon's edge.
function fromPolygon(polygon: readonly Point[]): number[] {
  return ANGLES.map((_, k) => {
    let best = 0;
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i]!;
      const b = polygon[(i + 1) % polygon.length]!;
      const ex = b.x - a.x;
      const ey = b.y - a.y;
      const den = COS[k]! * ey - SIN[k]! * ex;
      if (Math.abs(den) < 1e-9) continue;
      const t = (a.x * ey - a.y * ex) / den;
      const u = (a.x * SIN[k]! - a.y * COS[k]!) / den;
      if (t > best && u >= 0 && u <= 1) best = t;
    }
    return best;
  });
}

// The outline around two circles, as a polygon.
function hullOfCircles(x1: number, y1: number, r1: number, x2: number, y2: number, rb: number) {
  const steps = 48;
  const base = Math.atan2(y2 - y1, x2 - x1);
  const spread = Math.acos(
    Math.max(-1, Math.min(1, (r1 - rb) / (Math.hypot(x2 - x1, y2 - y1) || 1e-6))),
  );
  const points: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const angle = base + spread + ((TAU - 2 * spread) * i) / steps;
    points.push({ x: x1 + Math.cos(angle) * r1, y: y1 + Math.sin(angle) * r1 });
  }
  for (let i = 0; i <= steps; i++) {
    const angle = base - spread + (2 * spread * i) / steps;
    points.push({ x: x2 + Math.cos(angle) * rb, y: y2 + Math.sin(angle) * rb });
  }
  return points;
}

// A regular polygon with corners rounded to `corner`, clockwise on screen.
function roundedPolygon(sides: number, radius: number, corner: number, rotation: number) {
  const vertices = Array.from({ length: sides }, (_, i) => {
    const angle = (rotation * Math.PI) / 180 + (i / sides) * TAU;
    return { x: Math.cos(angle) * (radius - corner), y: Math.sin(angle) * (radius - corner) };
  });
  const outward = (a: Point, b: Point) => Math.atan2(-(b.x - a.x), b.y - a.y);
  const points: Point[] = [];
  vertices.forEach((vertex, i) => {
    const from = outward(vertices[(i - 1 + sides) % sides]!, vertex);
    let turn = outward(vertex, vertices[(i + 1) % sides]!) - from;
    while (turn > Math.PI) turn -= TAU;
    while (turn < -Math.PI) turn += TAU;
    for (let k = 0; k <= 10; k++) {
      const angle = from + (turn * k) / 10;
      points.push({
        x: vertex.x + Math.cos(angle) * corner,
        y: vertex.y + Math.sin(angle) * corner,
      });
    }
  });
  return fromPolygon(points);
}

const PROFILES: Record<Shape, number[]> = {
  circle: ANGLES.map(() => 1),
  pebble: normalized(
    ANGLES.map((a) => 1 + 0.075 * Math.cos(2 * a + 0.5) + 0.035 * Math.cos(3 * a + 2.1)),
    1.02,
  ),
  squircle: normalized(superellipse(4.2), 1.15),
  capsule: fromPolygon(hullOfCircles(-0.42, 0, 0.62, 0.42, 0, 0.62)),
  triangle: roundedPolygon(3, 1.12, 0.34, -90),
  hexagon: roundedPolygon(6, 1.04, 0.26, 0),
  cloud: normalized(
    unionOfCircles([
      { x: -0.44, y: 0.2, r: 0.54 },
      { x: 0.46, y: 0.2, r: 0.5 },
      { x: 0.02, y: 0.3, r: 0.6 },
      { x: -0.24, y: -0.3, r: 0.48 },
      { x: 0.3, y: -0.24, r: 0.44 },
    ]),
    1.02,
  ),
  droplet: normalized(fromPolygon(hullOfCircles(0, 0.28, 0.66, 0, -0.96, 0.05)), 1.04),
};

function radiusAt(radii: readonly number[], angle: number): number {
  const t = ((((angle / TAU) % 1) + 1) % 1) * radii.length;
  const i = Math.floor(t);
  const from = radii[i % radii.length]!;
  return from + (radii[(i + 1) % radii.length]! - from) * (t - i);
}

// The outline through the samples as Catmull-Rom curves.
export function bodyPath(shape: Shape): string {
  const points = PROFILES[shape].map((radius, i) => ({
    x: radius * COS[i]! * RADIUS,
    y: radius * SIN[i]! * RADIUS,
  }));
  const n = points.length;
  let d = `M${r2(points[0]!.x)} ${r2(points[0]!.y)}`;
  for (let i = 0; i < n; i++) {
    const [p0, p1, p2, p3] = [-1, 0, 1, 2].map((k) => points[(i + k + n) % n]!) as [
      Point,
      Point,
      Point,
      Point,
    ];
    d += `C${r2(p1.x + (p2.x - p0.x) / 6)} ${r2(p1.y + (p2.y - p0.y) / 6)} ${r2(p2.x - (p3.x - p1.x) / 6)} ${r2(p2.y - (p3.y - p1.y) / 6)} ${r2(p2.x)} ${r2(p2.y)}`;
  }
  return `${d}Z`;
}

// Eyes are capsules painted on a sphere: the head turns (yaw right, pitch up,
// roll), each eye sits `split` degrees off the middle and has its own width,
// height, tilt and openness.
interface Gaze {
  yaw: number;
  pitch: number;
  roll: number;
}
interface EyeShape {
  w: number;
  h: number;
  tilt: number;
  open: number;
}
interface Pose {
  gaze: Gaze;
  split: number;
  eyes: [EyeShape, EyeShape];
}

const eye = (w: number, h: number, tilt = 0, open = 1): EyeShape => ({ w, h, tilt, open });
const pair = (w: number, h: number, tilt = 0, open = 1): [EyeShape, EyeShape] => [
  eye(w, h, tilt, open),
  eye(w, h, -tilt, open),
];

const POSES: Record<Expression, Pose> = {
  neutral: {
    gaze: { yaw: 28.49, pitch: 28.62, roll: -13 },
    split: 15.46,
    eyes: [eye(0.186, 0.412), eye(0.186, 0.412)],
  },
  attentive: { gaze: { yaw: 4, pitch: 5, roll: -4 }, split: 16, eyes: pair(0.21, 0.44) },
  surprised: { gaze: { yaw: 3, pitch: -3, roll: 0 }, split: 19, eyes: pair(0.45, 0.47) },
  excited: { gaze: { yaw: 6, pitch: -14, roll: 0 }, split: 19.5, eyes: pair(0.4, 0.56, -10) },
  happy: { gaze: { yaw: 5, pitch: 9, roll: 0 }, split: 17, eyes: pair(0.27, 0.17, 14) },
  laughing: { gaze: { yaw: 4, pitch: 14, roll: 0 }, split: 18, eyes: pair(0.34, 0.13, 20) },
  angry: { gaze: { yaw: 3, pitch: 7, roll: 0 }, split: 17, eyes: pair(0.34, 0.15, 30) },
  sad: { gaze: { yaw: 3, pitch: -13, roll: 0 }, split: 16, eyes: pair(0.22, 0.4, -28) },
  scared: { gaze: { yaw: 2, pitch: -20, roll: 0 }, split: 20.5, eyes: pair(0.4, 0.6) },
  suspicious: {
    gaze: { yaw: 12, pitch: 6, roll: -6 },
    split: 16,
    eyes: [eye(0.21, 0.4), eye(0.22, 0.15)],
  },
  confused: {
    gaze: { yaw: -14, pitch: 3, roll: 8 },
    split: 16.5,
    eyes: [eye(0.2, 0.44, -18), eye(0.28, 0.17, 14)],
  },
  curious: {
    gaze: { yaw: 16, pitch: -9, roll: -15 },
    split: 16.5,
    eyes: [eye(0.24, 0.46, -8), eye(0.2, 0.38, -8)],
  },
  proud: { gaze: { yaw: 5, pitch: 17, roll: 0 }, split: 17, eyes: pair(0.3, 0.15, 18) },
  shy: { gaze: { yaw: -19, pitch: -14, roll: -7 }, split: 14, eyes: pair(0.17, 0.3) },
  unimpressed: { gaze: { yaw: -22, pitch: 2, roll: 0 }, split: 16, eyes: pair(0.3, 0.12) },
  sleepy: { gaze: { yaw: 6, pitch: -9, roll: -3 }, split: 16, eyes: pair(0.2, 0.42, 0, 0.42) },
};

type Vec3 = [number, number, number];
const radians = (degrees: number) => (degrees * Math.PI) / 180;
function spin(u: Vec3, v: Vec3, angle: number): [Vec3, Vec3] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [
    [u[0] * c + v[0] * s, u[1] * c + v[1] * s, u[2] * c + v[2] * s],
    [v[0] * c - u[0] * s, v[1] * c - u[1] * s, v[2] * c - u[2] * s],
  ];
}

function capsulePath(width: number, height: number): string {
  const hw = Math.max(width, 0.01) / 2;
  const hh = Math.max(height, 0.01) / 2;
  const r = Math.min(hw, hh);
  return (
    `M${r2(-hw)} ${r2(-hh + r)}A${r2(r)} ${r2(r)} 0 0 1 ${r2(-hw + r)} ${r2(-hh)}` +
    `L${r2(hw - r)} ${r2(-hh)}A${r2(r)} ${r2(r)} 0 0 1 ${r2(hw)} ${r2(-hh + r)}` +
    `L${r2(hw)} ${r2(hh - r)}A${r2(r)} ${r2(r)} 0 0 1 ${r2(hw - r)} ${r2(hh)}` +
    `L${r2(-hw + r)} ${r2(hh)}A${r2(r)} ${r2(r)} 0 0 1 ${r2(-hw)} ${r2(hh - r)}Z`
  );
}

// One eye: a capsule around 0,0 drawn with `matrix` and moved to x,y, so a
// blink can squash it around its own middle.
export interface Eye {
  x: number;
  y: number;
  matrix: string;
  d: string;
  opacity: number;
}

export function eyesOf(shape: Shape, expression: Expression): Eye[] {
  const { gaze, split, eyes } = POSES[expression];
  let forward: Vec3 = [0, 0, 1];
  let right: Vec3 = [1, 0, 0];
  let down: Vec3 = [0, 1, 0];
  [forward, right] = spin(forward, right, radians(gaze.yaw));
  [down, forward] = spin(down, forward, radians(gaze.pitch));
  [right, down] = spin(right, down, radians(gaze.roll));
  const drawn: Eye[] = [];
  [-1, 1].forEach((side, i) => {
    const [front, across] = spin(forward, right, radians(split * side));
    if (front[2] <= 0.02) return;
    const config = eyes[i]!;
    const x = front[0] * RADIUS;
    const y = front[1] * RADIUS;
    // Eyes stay inside a body that is not round.
    const fit = radiusAt(PROFILES[shape], Math.atan2(y, x));
    const phi = radians(config.tilt);
    const [cp, sp] = [Math.cos(phi), Math.sin(phi)];
    const squash = 0.06 + 0.94 * Math.min(1, Math.max(0, config.open));
    const matrix = [
      across[0] * cp + down[0] * sp,
      (across[1] * cp + down[1] * sp) * squash,
      -across[0] * sp + down[0] * cp,
      (-across[1] * sp + down[1] * cp) * squash,
      0,
      0,
    ];
    drawn.push({
      x: r2(x * fit),
      y: r2(y * fit),
      matrix: matrix.map(r2).join(" "),
      d: capsulePath(config.w * RADIUS, config.h * RADIUS),
      opacity: r2(Math.min(1, front[2] / 0.12)),
    });
  });
  return drawn;
}

const DARK_EYES = "#1b1b1b";
const LIGHT_EYES = "#ffffff";

// WCAG relative luminance of a #rrggbb color.
function luminance(color: string): number {
  const value = Number.parseInt(color.slice(1), 16);
  const linear = (shift: number) => {
    const channel = ((value >> shift) & 255) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(16) + 0.7152 * linear(8) + 0.0722 * linear(0);
}

// Whichever eyes stand out more against the body.
export function eyeColor(color: string): string {
  const body = luminance(color) + 0.05;
  const dark = body / (luminance(DARK_EYES) + 0.05);
  const light = (luminance(LIGHT_EYES) + 0.05) / body;
  return dark >= light ? DARK_EYES : LIGHT_EYES;
}

export function avatarSvg(look: Look, expression: Expression = look.expression): string {
  const ink = eyeColor(look.color);
  const eyes = eyesOf(look.shape, expression)
    .map(
      (one) =>
        `<path transform="translate(${one.x} ${one.y}) matrix(${one.matrix})" d="${one.d}" fill="${ink}"${one.opacity < 1 ? ` opacity="${one.opacity}"` : ""}/>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${AVATAR_VIEW_BOX}"><path d="${bodyPath(look.shape)}" fill="${look.color}"/>${eyes}</svg>`;
}

export function avatarDataUrl(look: Look): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(avatarSvg(look))}`;
}

// A look saved before looks existed, and the nearest old look for a
// 1ma-sidebar released before them.
const SHAPE_OF_LEGACY: Record<Appearance["shape"], Shape> = {
  circle: "circle",
  squircle: "squircle",
  blob: "pebble",
  pill: "capsule",
};
const EXPRESSION_OF_LEGACY: Record<Appearance["face"], Expression> = {
  calm: "neutral",
  happy: "happy",
  focused: "attentive",
  curious: "curious",
};

export function lookOf(appearance: Appearance): Look {
  return {
    shape: SHAPE_OF_LEGACY[appearance.shape],
    expression: EXPRESSION_OF_LEGACY[appearance.face],
    color: appearance.color,
    motion: "calm",
  };
}

// A 1ma-bots released before looks sends only the old appearance.
export const lookOfBot = (bot: { appearance: Appearance; look?: Look | undefined }): Look =>
  bot.look ?? lookOf(bot.appearance);

const LEGACY_SHAPE: Record<Shape, Appearance["shape"]> = {
  circle: "circle",
  pebble: "blob",
  squircle: "squircle",
  capsule: "pill",
  triangle: "blob",
  hexagon: "circle",
  cloud: "blob",
  droplet: "blob",
};
const LEGACY_FACE: Record<Expression, Appearance["face"]> = {
  neutral: "calm",
  attentive: "focused",
  happy: "happy",
  curious: "curious",
  surprised: "curious",
  excited: "happy",
  laughing: "happy",
  proud: "happy",
  shy: "calm",
  confused: "curious",
  suspicious: "focused",
  unimpressed: "focused",
  sleepy: "focused",
  sad: "calm",
  scared: "curious",
  angry: "focused",
};

export function legacyOf(look: Look): Appearance {
  return { shape: LEGACY_SHAPE[look.shape], face: LEGACY_FACE[look.expression], color: look.color };
}
