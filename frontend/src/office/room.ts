import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

/** One room, one draw call. Every piece is a coloured primitive merged into a single geometry. */
export const COLORS = { floor: "#5c5246", plank: "#665b4d", slab: "#211d17", wall: "#7a6f61", wallTop: "#9a8c78", trim: "#322c24", wood: "#7a5636", woodDark: "#543a24", desk: "#8a6340", metal: "#2a2825", screen: "#0f0e0c", cushion: "#6b2f22", rug: "#8a3f2a", rug2: "#2f4a42", fridge: "#b9b2a5", board: "#2b2721", bone: "#e8e2d4", plant: "#4f7a56", pot: "#8d4a30", stone: "#5b554c", glass: "#26343a" };

const parts: THREE.BufferGeometry[] = [];
function add(g: THREE.BufferGeometry, color: string, x: number, y: number, z: number, o: { ry?: number; rx?: number; rz?: number } = {}) {
  const n = g.index ? g.toNonIndexed() : g;
  n.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(o.rx ?? 0, o.ry ?? 0, o.rz ?? 0)).setPosition(x, y, z));
  const c = new THREE.Color(color), cnt = n.attributes.position.count, arr = new Float32Array(cnt * 3);
  for (let i = 0; i < cnt; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  n.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  n.deleteAttribute("uv");
  parts.push(n);
}
const box = (w: number, h: number, d: number, color: string, x: number, y: number, z: number, o?: any) => add(new THREE.BoxGeometry(w, h, d), color, x, y, z, o);
const cyl = (a: number, b: number, h: number, s: number, color: string, x: number, y: number, z: number, o?: any) => add(new THREE.CylinderGeometry(a, b, h, s), color, x, y, z, o);

/** Where the whiteboard hangs on the back wall: centre, width and height, in room units. */
export const WHITEBOARD = { x: -4.45, y: 1.62, z: -4.92, w: 3.3, h: 1.72 };

export interface Spot { x: number; z: number; face: number; pose: "sit" | "stand" | "sofa"; y?: number }
/** Desks face the back wall so screens are readable from the camera side. */
export const DESKS: { x: number; z: number; spot: Spot }[] = [[-3.6, -2.2], [-0.2, -2.2], [3.2, -2.2], [-2.2, 3.0], [1.4, 3.0]].map(([x, z]) => ({ x, z, spot: { x, z: z + 0.95, face: Math.PI, pose: "sit" as const } }));
export const LOCKED_DESK = { x: 5.0, z: 3.0 };
export const PLACES: Record<string, Spot[]> = {
  board: [0, 1, 2, 3, 4].map((i) => ({ x: -5.6, z: -2.6 + i * 0.95, face: -Math.PI / 2, pose: "stand" as const })),
  wall: [0, 1, 2, 3, 4].map((i) => ({ x: -1.9 + i * 1.5, z: -4.15, face: Math.PI, pose: "stand" as const })),
  hearth: [0, 1, 2, 3, 4].map((i) => { const a = -0.3 + i * 0.75; return { x: 5.1 + Math.cos(a + Math.PI) * 1.35, z: 0.3 + Math.sin(a + Math.PI) * 1.35, face: Math.atan2(5.1 - (5.1 + Math.cos(a + Math.PI) * 1.35), 0.3 - (0.3 + Math.sin(a + Math.PI) * 1.35)), pose: "stand" as const }; }),
  fridge: [0, 1, 2].map((i) => ({ x: 5.0 - i * 0.8, z: -3.75, face: Math.PI, pose: "stand" as const })),
  sofa: [0, 1, 2, 3, 4].map((i) => (i < 3 ? { x: -5.75, z: 2.2 + i * 0.85, face: Math.PI / 2, pose: "sofa" as const, y: 0.12 } : { x: -4.6 + (i - 3) * 0.85, z: 4.35, face: Math.PI, pose: "sofa" as const, y: 0.12 })),
};

export function buildRoom(): THREE.BufferGeometry {
  parts.length = 0;
  box(14.6, 0.7, 10.8, COLORS.slab, 0, -0.42, 0);
  for (let i = 0; i < 18; i++) box(0.76, 0.1, 10, i % 3 ? COLORS.floor : COLORS.plank, -6.6 + i * 0.777, -0.05, 0);
  // two walls, windows cut as darker panels
  box(14, 2.9, 0.22, COLORS.wall, 0, 1.4, -5.05); box(14.2, 0.12, 0.34, COLORS.wallTop, 0, 2.9, -5.05); box(14, 0.22, 0.28, COLORS.trim, 0, 0.1, -5.0);
  box(0.22, 2.9, 10.2, COLORS.wall, -7.05, 1.4, 0); box(0.34, 0.12, 10.4, COLORS.wallTop, -7.05, 2.9, 0); box(0.28, 0.22, 10.2, COLORS.trim, -7.0, 0.1, 0);
  for (const z of [1.5, 3.6]) { box(0.06, 1.3, 1.5, COLORS.trim, -6.93, 1.75, z); box(0.07, 1.14, 1.34, COLORS.glass, -6.92, 1.75, z); }
  // job board
  box(0.1, 1.75, 4.6, COLORS.woodDark, -6.9, 1.6, -1.1); box(0.08, 1.55, 4.4, COLORS.board, -6.85, 1.6, -1.1);
  // terminal wall
  box(7.4, 1.5, 0.12, COLORS.trim, 1.1, 1.55, -4.9); box(7.6, 0.12, 0.5, COLORS.wood, 1.1, 0.72, -4.78);
  // desks
  const desk = (x: number, z: number, dim = false) => {
    const top = dim ? COLORS.woodDark : COLORS.desk;
    box(1.9, 0.09, 0.95, top, x, 0.74, z); for (const [a, b] of [[-0.85, -0.38], [0.85, -0.38], [-0.85, 0.38], [0.85, 0.38]]) box(0.09, 0.72, 0.09, COLORS.metal, x + a, 0.36, z + b);
    box(0.5, 0.5, 0.75, COLORS.woodDark, x + 0.6, 0.42, z);
    box(1.0, 0.62, 0.06, COLORS.metal, x - 0.1, 1.2, z - 0.28); box(0.1, 0.3, 0.1, COLORS.metal, x - 0.1, 0.9, z - 0.28); box(0.4, 0.03, 0.24, COLORS.metal, x - 0.1, 0.8, z - 0.28);
    box(0.62, 0.03, 0.22, COLORS.trim, x - 0.1, 0.8, z + 0.12); cyl(0.06, 0.05, 0.13, 8, COLORS.bone, x - 0.72, 0.85, z + 0.1);
    // chair
    box(0.56, 0.08, 0.54, COLORS.metal, x, 0.5, z + 0.95); box(0.52, 0.62, 0.08, COLORS.metal, x, 0.85, z + 1.25); cyl(0.05, 0.05, 0.4, 6, COLORS.trim, x, 0.28, z + 0.95); cyl(0.3, 0.34, 0.06, 5, COLORS.trim, x, 0.06, z + 0.95);
  };
  for (const d of DESKS) desk(d.x, d.z);
  desk(LOCKED_DESK.x, LOCKED_DESK.z, true);
  for (const x of [4.0, 6.0]) { cyl(0.05, 0.05, 0.9, 6, COLORS.wood, x, 0.45, 4.35); cyl(0.14, 0.16, 0.05, 8, COLORS.metal, x, 0.03, 4.35); }
  box(2.0, 0.05, 0.05, COLORS.rug, 5.0, 0.82, 4.35);
  // rugs
  cyl(1.75, 1.75, 0.03, 24, COLORS.rug2, -0.2, 0.015, 0.4); cyl(1.45, 1.45, 0.035, 24, "#3a5a50", -0.2, 0.018, 0.4);
  box(2.6, 0.03, 3.4, COLORS.rug, -4.9, 0.015, 3.1);
  // rest area
  box(0.9, 0.4, 2.9, COLORS.cushion, -6.1, 0.3, 3.05); box(0.3, 0.95, 2.9, "#5a261b", -6.55, 0.55, 3.05); for (const z of [1.5, 4.6]) box(0.9, 0.6, 0.24, "#5a261b", -6.1, 0.4, z);
  box(1.9, 0.4, 0.85, COLORS.cushion, -4.2, 0.3, 4.6); box(1.9, 0.9, 0.28, "#5a261b", -4.2, 0.5, 4.95);
  cyl(0.55, 0.5, 0.08, 10, COLORS.wood, -4.6, 0.42, 2.9); cyl(0.08, 0.12, 0.4, 8, COLORS.woodDark, -4.6, 0.2, 2.9);
  // kitchen
  box(1.0, 2.0, 0.8, COLORS.fridge, 5.2, 1.0, -4.45); box(0.94, 0.02, 0.02, COLORS.trim, 5.2, 1.28, -4.04); box(0.05, 0.42, 0.06, COLORS.metal, 4.84, 1.6, -4.03); box(0.05, 0.6, 0.06, COLORS.metal, 4.84, 0.85, -4.03);
  box(0.95, 0.9, 0.8, COLORS.woodDark, 6.3, 0.45, -4.45); box(1.0, 0.07, 0.86, COLORS.bone, 6.3, 0.93, -4.45); cyl(0.14, 0.12, 0.3, 8, COLORS.metal, 6.3, 1.1, -4.45);
  // hearth
  cyl(0.95, 1.1, 0.3, 8, COLORS.stone, 5.1, 0.15, 0.3); cyl(0.78, 0.85, 0.16, 8, COLORS.trim, 5.1, 0.36, 0.3); for (let i = 0; i < 4; i++) cyl(0.09, 0.09, 1.0, 6, COLORS.woodDark, 5.1, 0.47, 0.3, { rz: Math.PI / 2, ry: (i * Math.PI) / 4 });
  // plants and shelf
  for (const [x, z, s] of [[-6.4, -4.4, 1.15], [6.5, 4.6, 0.9], [6.5, -2.2, 1]] as const) { cyl(0.26 * s, 0.19 * s, 0.4 * s, 8, COLORS.pot, x, 0.2 * s, z); add(new THREE.ConeGeometry(0.45 * s, 0.9 * s, 6), COLORS.plant, x, 0.8 * s, z); add(new THREE.ConeGeometry(0.33 * s, 0.7 * s, 6), "#5f8c66", x, 1.25 * s, z); }
  // The shelf hangs on the side wall above the corner plant, so the back wall is free for the whiteboard.
  box(0.36, 0.08, 1.2, COLORS.wood, -6.85, 2.0, -4.15); box(0.36, 0.08, 1.2, COLORS.wood, -6.85, 2.55, -4.15);
  ["#7a3b2a", "#c9a24a", "#3f5b54", "#8d8473", "#5c3a2a"].forEach((c, i) => box(0.24, 0.34 + (i % 3) * 0.05, 0.13, c, -6.85, 2.24, -4.6 + i * 0.19));
  const g = mergeGeometries(parts)!;
  g.computeVertexNormals();
  parts.length = 0;
  return g;
}

/** Aisle between the desk rows. Walking detours through it so nobody crosses furniture. */
const AISLE = 0.75;
export function route(from: { x: number; z: number }, to: Spot): THREE.Vector2[] {
  const p: THREE.Vector2[] = [];
  if (Math.hypot(from.x - to.x, from.z - to.z) < 1.1) return [new THREE.Vector2(to.x, to.z)];
  const lane = (x: number, z: number) => { for (const d of [...DESKS, LOCKED_DESK]) if (Math.abs(x - d.x) < 1.15 && Math.abs(z - (d.z + 0.5)) < 1.5 && z > d.z - 0.6) return x + (x >= d.x ? 1 : -1) * (1.3 - Math.abs(x - d.x)); return x; };
  const back = (z: number) => z < -3.2;
  const side = (x: number) => (x < 1.5 ? -1.9 : 1.5);
  if (back(from.z)) { const sx = side(from.x); p.push(new THREE.Vector2(sx, -3.6), new THREE.Vector2(sx, AISLE)); }
  else if (from.z < -0.9 || from.z > 1.7) { const lx = lane(from.x, from.z); p.push(new THREE.Vector2(lx, from.z), new THREE.Vector2(lx, AISLE)); }
  if (back(to.z)) { const sx = side(to.x); p.push(new THREE.Vector2(sx, AISLE), new THREE.Vector2(sx, -3.6)); }
  else if (to.z < -0.9 || to.z > 1.7) { const lx = lane(to.x, to.z); p.push(new THREE.Vector2(lx, AISLE), new THREE.Vector2(lx, to.z)); }
  p.push(new THREE.Vector2(to.x, to.z));
  return p;
}
