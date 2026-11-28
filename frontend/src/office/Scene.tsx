import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { buildRoom, DESKS, LOCKED_DESK, PLACES, route, WHITEBOARD, type Spot } from "./room";

/** look gives a character something of its own to wear. illustrative marks a figure that is decor, not an agent. */
export type Look = "glasses" | "cap" | "headset" | "beanie" | "bun";
export interface OfficeAgent { id: string; name: string; archetype: string; state: string; paused: boolean; pendingTx: boolean; tint: string; look?: Look; illustrative?: boolean; roam?: ("sofa" | "fridge" | "hearth")[] }
/** How the camera may move. full: the office pages. rotate: drag to turn, no zoom or pan, so the page still scrolls. none: fixed. */
export type Controls = "full" | "rotate" | "none";
export const TINTS = ["#d9a514", "#3f9c7d", "#c9583d", "#c4b79c", "#7288b5"];

/** Work states come from the runtime. Only "idle" is allowed to wander, and wandering earns nothing. */
const STATION: Record<string, keyof typeof PLACES | "desk"> = { job_board: "board", thinking: "desk", reading: "desk", submitting: "desk", trading: "desk", paying: "desk", inspecting: "wall", verifying: "hearth", waiting: "hearth", unfunded: "hearth", approval: "hearth" };
const AMBIENT: (keyof typeof PLACES)[] = ["sofa", "fridge", "hearth", "sofa"];

const mats = new Map<string, THREE.MeshLambertMaterial>();
const mat = (c: string, emissive?: string) => { const k = c + (emissive ?? ""); let m = mats.get(k); if (!m) mats.set(k, (m = new THREE.MeshLambertMaterial({ color: c, flatShading: true, ...(emissive ? { emissive, emissiveIntensity: 0.9 } : {}) }))); return m; };
const G = {
  torso: new THREE.CylinderGeometry(0.2, 0.27, 0.56, 7), head: new THREE.IcosahedronGeometry(0.215, 1), hair: new THREE.SphereGeometry(0.235, 7, 5, 0, Math.PI * 2, 0, Math.PI * 0.55),
  arm: new THREE.CapsuleGeometry(0.066, 0.32, 2, 6).translate(0, -0.2, 0), leg: new THREE.CapsuleGeometry(0.085, 0.3, 2, 6).translate(0, -0.21, 0), shoe: new THREE.BoxGeometry(0.15, 0.09, 0.24).translate(0, -0.45, 0.04),
  brim: new THREE.CylinderGeometry(0.245, 0.25, 0.09, 12, 1, false, 0, Math.PI * 2), band: new THREE.TorusGeometry(0.235, 0.022, 5, 20), knot: new THREE.SphereGeometry(0.1, 8, 6), beanie: new THREE.SphereGeometry(0.25, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.6), pad: new THREE.CylinderGeometry(0.07, 0.07, 0.06, 10),
  cup: new THREE.CylinderGeometry(0.05, 0.04, 0.12, 7), box: new THREE.BoxGeometry(1, 1, 1), ring: new THREE.TorusGeometry(0.42, 0.03, 6, 28), disc: new THREE.CircleGeometry(0.34, 18), hit: new THREE.CylinderGeometry(0.5, 0.5, 1.7, 8), flame: new THREE.ConeGeometry(0.42, 1.15, 6),
};
const shade = new THREE.MeshBasicMaterial({ color: "#000", transparent: true, opacity: 0.3, depthWrite: false });
const hitMat = new THREE.MeshBasicMaterial({ visible: false });
const SKIN = ["#c98f66", "#8a5a3c", "#e0b088", "#6b442c", "#b47a54"], HAIR = ["#1d1713", "#3a2418", "#121212", "#5a4330", "#20191a"];

function Character({ a, i, still, selected, onPick, label }: { a: OfficeAgent; i: number; still: boolean; selected: boolean; onPick: (id: string) => void; label: (id: string, v: THREE.Vector3) => void }) {
  const root = useRef<THREE.Group>(null), body = useRef<THREE.Group>(null), lA = useRef<THREE.Group>(null), rA = useRef<THREE.Group>(null), lL = useRef<THREE.Group>(null), rL = useRef<THREE.Group>(null), head = useRef<THREE.Group>(null), cup = useRef<THREE.Mesh>(null), ring = useRef<THREE.Mesh>(null);
  const desk = DESKS[i].spot;
  const s = useRef({ path: [] as THREE.Vector2[], spot: desk as Spot, place: "", pose: "sit" as Spot["pose"], timer: 0, n: i, gait: 0, tmp: new THREE.Vector3() });
  // PYRA's monitors stand at what they watch: OWA at the job board, the others at the transaction wall.
  const station = a.paused ? "sofa" : a.state === "watching" ? (a.archetype === "research" ? "board" : "wall") : STATION[a.state];

  const go = (place: string) => {
    const st = s.current;
    if (st.place === place) return;
    st.place = place;
    const to = place === "desk" ? desk : PLACES[place][i % PLACES[place].length];
    st.spot = to;
    st.path = route(root.current!.position, to);
  };
  // On open, agents are already where their live state says they are.
  useEffect(() => {
    const p = station ?? (a.roam ?? AMBIENT)[i % (a.roam ?? AMBIENT).length];
    const to = p === "desk" ? desk : PLACES[p][i % PLACES[p].length];
    s.current.place = p; s.current.spot = to; s.current.path = []; s.current.timer = 8 + i * 5;
    root.current!.position.set(to.x, 0, to.z);
    root.current!.rotation.y = to.face;
  }, []);
  useEffect(() => { if (station) { go(station); if (still) { const st = s.current; st.path = []; root.current!.position.set(st.spot.x, 0, st.spot.z); root.current!.rotation.y = st.spot.face; } } else s.current.timer = 2 + i * 1.7; }, [station, still]);

  useFrame(({ clock }, raw) => {
    const dt = Math.min(raw, 0.06), st = s.current, g = root.current!, t = clock.elapsedTime + i * 1.3;
    const roam = a.roam ?? AMBIENT;
    if (!station && !still && !st.path.length) { st.timer -= dt; if (st.timer <= 0) { st.n++; st.timer = 14 + ((i * 7 + st.n * 5) % 16); go(roam[st.n % roam.length]); } }
    let walking = false;
    if (st.path.length) {
      const n = st.path[0], dx = n.x - g.position.x, dz = n.y - g.position.z, d = Math.hypot(dx, dz), step = 1.55 * dt;
      if (d <= step) { g.position.x = n.x; g.position.z = n.y; st.path.shift(); } else { g.position.x += (dx / d) * step; g.position.z += (dz / d) * step; walking = true; turn(g, Math.atan2(dx, dz), dt * 9); }
    } else turn(g, st.spot.face, dt * 7);
    const sit = !walking && !st.path.length && st.spot.pose !== "stand";
    const k = still ? 1 : 1 - Math.exp(-dt * 9);
    const L = THREE.MathUtils.lerp;
    const b = body.current!;
    b.position.y = L(b.position.y, sit ? (st.spot.pose === "sofa" ? 0.4 + (st.spot.y ?? 0) : 0.46) : 0.52 + (walking ? Math.abs(Math.sin(st.gait)) * 0.035 : 0), k);
    b.rotation.x = L(b.rotation.x, st.spot.pose === "sofa" && sit ? -0.2 : 0, k);
    // Breathing: a slow rise of the chest, never while walking, never with motion off.
    b.scale.y = still || walking ? 1 : 1 + Math.sin(t * 1.7) * 0.014;
    if (walking) st.gait += dt * 8.5;
    const sw = walking ? Math.sin(st.gait) * 0.62 : 0;
    const working = sit && st.place === "desk" && ["reading", "submitting", "trading", "paying"].includes(a.state);
    const think = sit && st.place === "desk" && a.state === "thinking";
    const drink = !walking && st.place === "fridge" && Math.sin(t * 0.55) > 0.1;
    const inspect = !walking && (st.place === "wall" || st.place === "board") && !st.path.length;
    const type = working && !still ? Math.sin(t * 13) * 0.07 : 0;
    lL.current!.rotation.x = L(lL.current!.rotation.x, sit ? -1.5 : sw, k); rL.current!.rotation.x = L(rL.current!.rotation.x, sit ? -1.5 : -sw, k);
    lA.current!.rotation.x = L(lA.current!.rotation.x, working ? -1.15 + type : think ? -0.5 : inspect ? -0.35 : sit ? -0.45 : -sw * 0.8, k);
    rA.current!.rotation.x = L(rA.current!.rotation.x, working ? -1.15 - type : think ? -2.15 : drink ? -2.1 : inspect ? -1.75 + (still ? 0 : Math.sin(t * 1.4) * 0.22) : sit ? -0.45 : sw * 0.8, k);
    rA.current!.rotation.z = L(rA.current!.rotation.z, think ? 0.45 : 0, k);
    head.current!.rotation.x = L(head.current!.rotation.x, working ? 0.16 : drink ? -0.22 : inspect ? -0.1 : still ? 0 : Math.sin(t * 0.8) * 0.05, k);
    head.current!.rotation.y = L(head.current!.rotation.y, still || working ? 0 : Math.sin(t * 0.37) * 0.3, k);
    cup.current!.visible = st.place === "fridge" && !walking;
    const rg = ring.current!;
    rg.visible = selected || a.pendingTx;
    if (a.pendingTx && !still) rg.scale.setScalar(1 + Math.sin(t * 3) * 0.08);
    label(a.id, st.tmp.set(g.position.x, b.position.y + 1.32, g.position.z));
  });
  return (
    <group ref={root}>
      <mesh geometry={G.disc} material={shade} rotation-x={-Math.PI / 2} position-y={0.04} />
      <mesh ref={ring} geometry={G.ring} material={mat(a.pendingTx ? "#ffcb30" : "#f4f1ea", a.pendingTx ? "#ffcb30" : "#f4f1ea")} rotation-x={Math.PI / 2} position-y={0.06} visible={false} />
      <mesh geometry={G.hit} material={hitMat} position-y={0.8} onClick={(e) => { e.stopPropagation(); onPick(a.id); }} onPointerOver={(e) => { e.stopPropagation(); document.body.style.cursor = "pointer"; }} onPointerOut={() => { document.body.style.cursor = ""; }} />
      <group ref={body} position-y={0.52}>
        <mesh geometry={G.torso} material={mat(a.tint)} position-y={0.32} castShadow />
        <group ref={head} position-y={0.8}><mesh geometry={G.head} material={mat(SKIN[i % 5])} castShadow /><mesh geometry={G.hair} material={mat(HAIR[i % 5])} position={[0, 0.05, -0.05]} rotation-x={-0.34} /><mesh geometry={G.box} material={mat("#171210")} scale={[0.035, 0.06, 0.02]} position={[0.075, -0.01, 0.2]} /><mesh geometry={G.box} material={mat("#171210")} scale={[0.035, 0.06, 0.02]} position={[-0.075, -0.01, 0.2]} />{a.look && <Accessory look={a.look} hair={HAIR[i % 5]} />}</group>
        <group ref={lA} position={[0.27, 0.53, 0]}><mesh geometry={G.arm} material={mat(a.tint)} /></group>
        <group ref={rA} position={[-0.27, 0.53, 0]}><mesh geometry={G.arm} material={mat(a.tint)} /><mesh ref={cup} geometry={G.cup} material={mat("#e8e2d4")} position={[0, -0.44, 0.08]} visible={false} /></group>
        <group ref={lL} position={[0.11, 0.04, 0]}><mesh geometry={G.leg} material={mat("#24211d")} /><mesh geometry={G.shoe} material={mat("#12100e")} /></group>
        <group ref={rL} position={[-0.11, 0.04, 0]}><mesh geometry={G.leg} material={mat("#24211d")} /><mesh geometry={G.shoe} material={mat("#12100e")} /></group>
      </group>
    </group>
  );
}
/** One thing each character wears, so five people in one room are told apart without reading labels. */
function Accessory({ look, hair }: { look: Look; hair: string }) {
  if (look === "glasses") return <group position={[0, 0.005, 0.212]}>{[-0.078, 0.078].map((x) => <mesh key={x} geometry={G.box} material={mat("#111")} scale={[0.1, 0.066, 0.014]} position={[x, 0, 0]} />)}<mesh geometry={G.box} material={mat("#111")} scale={[0.06, 0.014, 0.012]} /></group>;
  if (look === "cap") return <><mesh geometry={G.hair} material={mat("#1d1b18")} position={[0, 0.07, -0.02]} rotation-x={-0.2} scale={1.04} /><mesh geometry={G.box} material={mat("#ffcb30")} scale={[0.3, 0.024, 0.17]} position={[0, 0.11, 0.21]} rotation-x={-0.12} /></>;
  if (look === "headset") return <><mesh geometry={G.band} material={mat("#2a2825")} position-y={0.03} scale={[1.04, 1.04, 1]} /><mesh geometry={G.pad} material={mat("#ffcb30")} position={[0.24, -0.01, 0]} rotation-z={Math.PI / 2} /><mesh geometry={G.pad} material={mat("#ffcb30")} position={[-0.24, -0.01, 0]} rotation-z={Math.PI / 2} /><mesh geometry={G.box} material={mat("#2a2825")} scale={[0.024, 0.024, 0.17]} position={[0.2, -0.1, 0.12]} rotation-y={0.5} /></>;
  if (look === "beanie") return <><mesh geometry={G.beanie} material={mat("#7a3b2a")} position-y={0.05} /><mesh geometry={G.band} material={mat("#5c2a1d")} rotation-x={Math.PI / 2} position-y={0.06} scale={[1.05, 1.05, 1.6]} /></>;
  return <mesh geometry={G.knot} material={mat(hair)} position={[0, 0.2, -0.13]} />;
}

function turn(g: THREE.Group, to: number, k: number) { const d = Math.atan2(Math.sin(to - g.rotation.y), Math.cos(to - g.rotation.y)); g.rotation.y += d * Math.min(1, k); }

function Hearth({ lit, still }: { lit: boolean; still: boolean }) {
  const g = useRef<THREE.Group>(null), light = useRef<THREE.PointLight>(null);
  useFrame(({ clock }) => {
    const t = clock.elapsedTime;
    g.current!.children.forEach((c, i) => { c.scale.y = (lit ? 1 : 0.45) * (still ? 1 : 1 + Math.sin(t * (5 + i) + i * 2) * 0.13); c.rotation.y = still ? 0 : t * (0.5 + i * 0.3); });
    light.current!.intensity = (lit ? 46 : 20) * (still ? 1 : 1 + Math.sin(t * 7) * 0.07);
  });
  return <><group ref={g} position={[5.1, 0.95, 0.3]}><mesh geometry={G.flame} material={mat("#ffb61e", "#ff9a10")} /><mesh geometry={G.flame} material={mat("#ffcb30", "#ffcb30")} scale={[0.62, 0.8, 0.62]} position={[0.14, -0.06, 0.12]} /><mesh geometry={G.flame} material={mat("#ffe9a0", "#ffdf70")} scale={[0.34, 0.55, 0.34]} position={[-0.1, -0.2, 0.1]} /></group><pointLight ref={light} color="#ffb347" position={[5.1, 1.7, 0.3]} distance={11} decay={1.6} /></>;
}

/** Monitors light for agents at work. The board shows one slip per open job. The wall shows recent transactions. */
function Screens({ agents, openJobs, txs }: { agents: OfficeAgent[]; openJobs: number; txs: ("pending" | "confirmed" | "failed")[] }) {
  return (
    <>
      {DESKS.map((d, i) => { const on = agents[i] && ["thinking", "reading", "submitting", "trading", "paying"].includes(agents[i].state); return <mesh key={i} geometry={G.box} scale={[0.9, 0.52, 0.02]} position={[d.x - 0.1, 1.2, d.z - 0.235]} material={on ? mat("#ffcb30", "#c79200") : mat("#0f0e0c")} />; })}
      {Array.from({ length: Math.min(openJobs, 15) }, (_, i) => <mesh key={i} geometry={G.box} scale={[0.02, 0.36, 0.5]} position={[-6.79, 2.1 - Math.floor(i / 5) * 0.48, -2.8 + (i % 5) * 0.82]} rotation-x={((i % 3) - 1) * 0.06} material={mat(i % 4 ? "#e8e2d4" : "#ffcb30")} />)}
      {Array.from({ length: 12 }, (_, i) => { const s = txs[i]; const c = s === "confirmed" ? "#58c9a0" : s === "failed" ? "#ff7a5c" : s === "pending" ? "#ffcb30" : "#1b1916"; return <mesh key={i} geometry={G.box} scale={[0.5, 0.5, 0.03]} position={[-2.2 + (i % 6) * 1.32 * 0.98, i < 6 ? 1.9 : 1.22, -4.82]} material={s ? mat("#14110e", c) : mat(c)} />; })}
    </>
  );
}

/** What the homepage camera should frame. Written by scroll, read every frame, never a React render. */
export interface Direction { focus: string | null; zoom: number; shift: number; lift: number; az: number }

/** The homepage camera. It travels to whatever direct.current names, eased, and leans a little toward the pointer. */
function Director({ direct, at, still }: { direct: React.RefObject<Direction>; at: React.RefObject<Map<string, THREE.Vector3>>; still: boolean }) {
  const { camera, size, invalidate } = useThree();
  const s = useRef({ target: new THREE.Vector3(0, 0.75, 0), want: new THREE.Vector3(), off: new THREE.Vector3(), zoom: 0, shift: 0, az: 0, px: 0, py: 0, tx: 0, ty: 0, first: true });
  useEffect(() => {
    if (still || !matchMedia("(pointer: fine)").matches) return;
    const m = (e: PointerEvent) => { s.current.tx = e.clientX / innerWidth - 0.5; s.current.ty = e.clientY / innerHeight - 0.5; };
    addEventListener("pointermove", m, { passive: true });
    return () => removeEventListener("pointermove", m);
  }, [still]);
  useEffect(() => { s.current.first = true; invalidate(); }, [size.width, size.height]);
  useFrame((_, raw) => {
    const c = camera as THREE.OrthographicCamera, d = direct.current!, st = s.current, dt = Math.min(raw, 0.05);
    const fit = Math.min(size.width / 18, size.height / 14.6);
    const p = d.focus ? at.current!.get(d.focus) : null;
    st.want.set(p ? p.x : 0, (p ? p.y - 1.05 : 0.75) + d.lift, p ? p.z : 0);
    const k = still || st.first ? 1 : 1 - Math.exp(-dt * 2.3), kp = still ? 0 : 1 - Math.exp(-dt * 2.8);
    st.first = false;
    st.target.lerp(st.want, k);
    st.zoom += (fit * d.zoom - st.zoom) * k; st.shift += (d.shift - st.shift) * k; st.az += (d.az - st.az) * k;
    st.px += (st.tx - st.px) * kp; st.py += (st.ty - st.py) * kp;
    // The base view is the office pages' angle. Azimuth turns it, the pointer adds a small lean.
    st.off.set(17, 15.5, 17).applyAxisAngle(THREE.Object3D.DEFAULT_UP, st.az + st.px * 0.09);
    st.off.y *= 1 - st.py * 0.08;
    c.position.copy(st.target).add(st.off);
    c.lookAt(st.target);
    c.zoom = st.zoom;
    c.setViewOffset(size.width, size.height, -size.width * st.shift, 0, size.width, size.height);
    c.updateProjectionMatrix();
  });
  return null;
}

/** Dust in the firelight and pale light from the windows. Depth, never information. */
function Atmosphere({ still, mobile }: { still: boolean; mobile: boolean }) {
  const dust = useRef<THREE.Points>(null);
  const geo = useMemo(() => {
    const n = mobile ? 70 : 160, a = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { const r = (i * 7919) % 1000 / 1000, q = (i * 104729) % 1000 / 1000, w = (i * 1299709) % 1000 / 1000; a[i * 3] = -6.5 + r * 13; a[i * 3 + 1] = 0.2 + q * 2.6; a[i * 3 + 2] = -4.6 + w * 9.4; }
    const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.BufferAttribute(a, 3)); return g;
  }, [mobile]);
  const dustMat = useMemo(() => new THREE.PointsMaterial({ color: "#ffe2a0", size: 2.2, sizeAttenuation: false, transparent: true, opacity: 0.5, depthWrite: false, blending: THREE.AdditiveBlending }), []);
  const shaftMat = useMemo(() => new THREE.MeshBasicMaterial({ color: "#a9c2ff", transparent: true, opacity: 0.05, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }), []);
  const shaft = useMemo(() => new THREE.PlaneGeometry(1.3, 4.2), []);
  useEffect(() => () => { geo.dispose(); dustMat.dispose(); shaftMat.dispose(); shaft.dispose(); }, [geo]);
  useFrame(({ clock }) => { if (still || !dust.current) return; const t = clock.elapsedTime; dust.current.position.y = Math.sin(t * 0.21) * 0.12; dust.current.rotation.y = Math.sin(t * 0.05) * 0.04; });
  return (
    <>
      <points ref={dust} geometry={geo} material={dustMat} />
      {[1.5, 3.6].map((z) => <mesh key={z} geometry={shaft} material={shaftMat} position={[-5.4, 1.05, z]} rotation={[0, 0, -0.95]} />)}
    </>
  );
}


/**
 * The office whiteboard: the official $PYRA contract, written up like a notice. Drawn once into a texture in the
 * site's own fonts, redrawn only to say it was copied. A click copies the address; the page also offers a real button.
 */
function Whiteboard({ ca, onCopy }: { ca: string; onCopy: () => Promise<boolean> }) {
  const [copied, setCopied] = useState(false);
  const { invalidate } = useThree();
  // The canvas gets its final size before the texture exists: resizing after the first upload leaves it blank on some GPUs.
  const canvas = useMemo(() => { const c = document.createElement("canvas"); c.width = 1280; c.height = Math.round((1280 * WHITEBOARD.h) / WHITEBOARD.w); return c; }, []);
  const tex = useMemo(() => { const t = new THREE.CanvasTexture(canvas); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t; }, [canvas]);
  useEffect(() => {
    let live = true;
    const draw = () => {
      if (!live) return;
      const W = canvas.width, H = canvas.height, g = canvas.getContext("2d")!;
      g.clearRect(0, 0, W, H);
      const bg = g.createLinearGradient(0, 0, W, H); bg.addColorStop(0, "#f6f4ee"); bg.addColorStop(1, "#e9e6de");
      g.fillStyle = bg; g.fillRect(0, 0, W, H);
      // Ghosts of old marker, as on any used whiteboard.
      g.globalAlpha = 0.05; g.strokeStyle = "#333"; g.lineWidth = 26; g.lineCap = "round";
      g.beginPath(); g.moveTo(140, H - 120); g.bezierCurveTo(420, H - 190, 760, H - 60, 1120, H - 150); g.stroke(); g.globalAlpha = 1;
      const sans = '"Archivo Variable", Archivo, system-ui, sans-serif', mono = '"Martian Mono Variable", ui-monospace, monospace';
      // Highlighter under the title, then the title.
      g.font = `800 72px ${sans}`; const tw = g.measureText("OFFICIAL $PYRA CONTRACT").width;
      g.fillStyle = "#ffcb30"; g.globalAlpha = 0.85; g.beginPath(); g.roundRect(66, 94, tw + 36, 74, 10); g.fill(); g.globalAlpha = 1;
      g.fillStyle = "#121110"; g.textBaseline = "alphabetic"; g.fillText("OFFICIAL $PYRA CONTRACT", 84, 154);
      // The address in two lines, as large as the board allows.
      g.font = `700 100px ${mono}`; const ms = Math.min(96, Math.floor((100 * (W - 168)) / g.measureText(ca.slice(0, 22)).width));
      g.fillStyle = "#121110"; g.font = `700 ${ms}px ${mono}`;
      g.fillText(ca.slice(0, 22), 84, 196 + ms * 1.25); g.fillText(ca.slice(22), 84, 196 + ms * 2.5);
      g.font = `600 46px ${sans}`;
      if (copied) { g.fillStyle = "#1f7a52"; g.fillText("Copied", 84, H - 60); }
      else { g.fillStyle = "#4d4840"; g.fillText("Robinhood Chain, chain 4663. Click to copy.", 84, H - 60); }
      tex.needsUpdate = true; invalidate();
    };
    const f = document.fonts;
    void (f ? Promise.all(["800 72px \"Archivo Variable\"", "500 34px \"Archivo Variable\"", "700 60px \"Martian Mono Variable\""].map((s) => f.load(s))).catch(() => []) : Promise.resolve([])).then(draw);
    return () => { live = false; };
  }, [ca, copied]);
  useEffect(() => () => tex.dispose(), [tex]);
  const frame = mat("#b8bcc2"), tray = mat("#8e939a");
  const { x, y, z, w, h } = WHITEBOARD;
  return (
    <group position={[x, y, z]}>
      <mesh geometry={G.box} material={frame} scale={[w + 0.1, h + 0.1, 0.05]} position-z={-0.01} />
      <mesh position-z={0.02} onClick={(e) => { e.stopPropagation(); void onCopy().then((ok) => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1800); } }); }} onPointerOver={(e) => { e.stopPropagation(); document.body.style.cursor = "copy"; }} onPointerOut={() => { document.body.style.cursor = ""; }}>
        <planeGeometry args={[w, h]} />
        <meshBasicMaterial map={tex} toneMapped={false} fog={false} />
      </mesh>
      <mesh geometry={G.box} material={tray} scale={[w * 0.7, 0.05, 0.12]} position={[0, -h / 2 - 0.06, 0.06]} />
      <mesh geometry={G.box} material={mat("#ffcb30")} scale={[0.16, 0.035, 0.035]} position={[-0.6, -h / 2 - 0.02, 0.08]} />
      <mesh geometry={G.box} material={mat("#1d1b18")} scale={[0.16, 0.035, 0.035]} position={[-0.38, -h / 2 - 0.02, 0.08]} />
    </group>
  );
}

function Rig({ still, mobile, controls, zoom, shift }: { still: boolean; mobile: boolean; controls: Controls; zoom: number; shift: number }) {
  const { camera, gl, size, invalidate } = useThree();
  useEffect(() => {
    const c = camera as THREE.OrthographicCamera;
    c.position.set(17, 15.5, 17);
    // Room for the title above and the roster below on wide screens, full width on phones.
    const fit = Math.min(size.width / 18, size.height / 14.6) * zoom;
    c.zoom = fit;
    // shift slides the picture sideways inside the canvas (a fraction of its width), so text beside it keeps clear.
    if (shift) c.setViewOffset(size.width, size.height, -size.width * shift, 0, size.width, size.height); else c.clearViewOffset();
    c.updateProjectionMatrix();
    // On a touch screen, or where the camera is fixed, nothing listens to the pointer, so the page scrolls through the room.
    if (controls === "none" || (controls === "rotate" && mobile)) { c.lookAt(0, 0.75, 0); (gl.domElement as any).__o = null; invalidate(); return; }
    const o = new OrbitControls(c, gl.domElement);
    o.target.set(0, 0.75, 0);
    if (controls === "rotate") { o.enableZoom = false; o.enablePan = false; o.rotateSpeed = 0.55; }
    o.enableDamping = !still; o.dampingFactor = 0.08; o.screenSpacePanning = true;
    o.minZoom = fit * 0.75; o.maxZoom = fit * 3.2;
    o.minPolarAngle = 0.72; o.maxPolarAngle = 1.18; o.minAzimuthAngle = Math.PI / 4 - 0.62; o.maxAzimuthAngle = Math.PI / 4 + 0.62;
    o.addEventListener("change", () => { o.target.x = THREE.MathUtils.clamp(o.target.x, -6, 6); o.target.z = THREE.MathUtils.clamp(o.target.z, -5, 5); o.target.y = THREE.MathUtils.clamp(o.target.y, 0, 1.5); invalidate(); });
    o.update();
    (gl.domElement as any).__o = o;
    // With motion off the room only draws when asked, so it is asked once the camera is set.
    invalidate();
    return () => o.dispose();
  }, [camera, gl, size.width, size.height, still, mobile, controls, zoom, shift]);
  useFrame(() => (gl.domElement as any).__o?.update());
  return null;
}

function Project({ refs, at }: { refs: React.RefObject<Map<string, HTMLElement>>; at: React.RefObject<Map<string, THREE.Vector3>> }) {
  const { camera, size } = useThree();
  const v = useMemo(() => new THREE.Vector3(), []);
  const sizes = useMemo(() => new WeakMap<HTMLElement, { w: number; h: number; n: number }>(), []);
  useFrame(() => {
    const put: { x: number; y: number; w: number; h: number; id: string; el: HTMLElement }[] = [];
    for (const [id, el] of refs.current!) {
      const p = at.current!.get(id);
      if (!p) continue;
      v.copy(p).project(camera);
      const box = sizes.get(el) ?? { w: el.offsetWidth, h: el.offsetHeight, n: 0 };
      if (box.n-- <= 0) { box.w = el.offsetWidth; box.h = el.offsetHeight; box.n = 30; }
      sizes.set(el, box);
      put.push({ id, el, x: ((v.x + 1) / 2) * size.width, y: ((1 - v.y) / 2) * size.height, w: box.w, h: box.h });
    }
    // The label nearest the bottom keeps its place. Any it would cover moves up.
    put.sort((a, b) => b.y - a.y || (a.id < b.id ? -1 : 1));
    put.forEach((a, i) => {
      for (let j = 0; a.w && j < i; j++) { const b = put[j]; if (b.w && Math.abs(a.x - b.x) < (a.w + b.w) / 2 + 2 && a.y > b.y - b.h - 2 && a.y - a.h < b.y + 2) { a.y = b.y - b.h - 3; j = -1; } }
      a.el.style.transform = `translate3d(${a.x}px, ${a.y}px, 0) translate(-50%, -100%)`;
    });
  });
  return null;
}

export default function Scene({ agents, openJobs, txs, selected, still, running, onPick, onEmpty, canAdd, labels, controls = "full", zoom = 1, shift = 0, direct, ca, onCopyCa }: { agents: OfficeAgent[]; openJobs: number; txs: ("pending" | "confirmed" | "failed")[]; selected: string | null; still: boolean; running: boolean; onPick: (id: string) => void; onEmpty: () => void; canAdd: boolean; labels: React.RefObject<Map<string, HTMLElement>>; controls?: Controls; zoom?: number; shift?: number; direct?: React.RefObject<Direction>; ca?: string | null; onCopyCa?: () => Promise<boolean> }) {
  const room = useMemo(buildRoom, []);
  const roomMat = useMemo(() => new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true }), []);
  const mobile = useMemo(() => matchMedia("(max-width: 860px), (pointer: coarse)").matches, []);
  const at = useRef(new Map<string, THREE.Vector3>());
  useEffect(() => { at.current.set("locked", new THREE.Vector3(LOCKED_DESK.x, 1.75, LOCKED_DESK.z)); DESKS.forEach((d, i) => at.current.set(`desk${i}`, new THREE.Vector3(d.x, 1.8, d.z))); at.current.set("board", new THREE.Vector3(-6.8, 2.75, -1.1)); return () => { room.dispose(); roomMat.dispose(); document.body.style.cursor = ""; }; }, []);
  const label = (id: string, v: THREE.Vector3) => { const o = at.current.get(id); if (o) o.copy(v); else at.current.set(id, v.clone()); };
  const busy = agents.some((a) => a.state !== "idle" && !a.paused);
  return (
    <Canvas orthographic dpr={mobile ? [1, 1.5] : [1, 2]} shadows={mobile ? false : "percentage"} frameloop={!running ? "never" : still ? "demand" : "always"} camera={{ position: [17, 15.5, 17], near: -40, far: 90 }} gl={{ antialias: true, powerPreference: mobile ? "low-power" : "high-performance" }} onPointerMissed={() => onPick("")}>
      <color attach="background" args={["#0b0b0c"]} />
      <hemisphereLight args={["#e6e1ff", "#8a5f3a", 2.1]} />
      {/* A cool rim from behind, against the warm key and the fire, so figures separate from the walls. */}
      <directionalLight color="#8fb0ff" intensity={0.85} position={[-12, 9, -11]} />
      {direct && <fog attach="fog" args={["#0b0b0c", 27, 47]} />}
      <directionalLight color="#ffe3b8" intensity={2.9} position={[9, 14, 5]} castShadow={!mobile} shadow-mapSize={[1024, 1024]} shadow-camera-left={-10} shadow-camera-right={10} shadow-camera-top={10} shadow-camera-bottom={-10} shadow-bias={-0.0008} />
      <mesh geometry={room} material={roomMat} castShadow={!mobile} receiveShadow={!mobile} />
      <Screens agents={agents} openJobs={openJobs} txs={txs} />
      <Hearth lit={busy} still={still} />
      {ca && onCopyCa && <Whiteboard ca={ca} onCopy={onCopyCa} />}
      {direct && <Atmosphere still={still} mobile={mobile} />}
      {agents.map((a, i) => <Character key={a.id} a={a} i={i} still={still} selected={selected === a.id} onPick={onPick} label={label} />)}
      {canAdd && DESKS.map((d, i) => !agents[i] && <mesh key={i} geometry={G.box} scale={[2, 1.4, 2]} position={[d.x, 0.7, d.z + 0.4]} material={hitMat} onClick={(e) => { e.stopPropagation(); onEmpty(); }} onPointerOver={() => { document.body.style.cursor = "pointer"; }} onPointerOut={() => { document.body.style.cursor = ""; }} />)}
      {direct ? <Director direct={direct} at={at} still={still} /> : <Rig still={still} mobile={mobile} controls={controls} zoom={zoom} shift={shift} />}
      <Project refs={labels} at={at} />
    </Canvas>
  );
}
