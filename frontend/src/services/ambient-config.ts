/**
 * Pure configuration + physics helpers for the desktop-web ambient background.
 * Kept free of React Native / DOM imports so gating rules and particle motion
 * can be unit tested under Node.
 */

export const AMBIENT_PARTICLE_CAP = 32;
export const AMBIENT_MIN_PARTICLES = 14;
export const AMBIENT_MAX_DPR = 1.75;
/** Above this frame gap (for example after a hidden tab) physics restarts. */
export const AMBIENT_MAX_FRAME_MS = 64;

export interface AmbientEnvironment {
  /** Web browser only; native apps never mount the canvas. */
  isWeb: boolean;
  /** User preference "Ambient Motion". */
  ambientMotion: boolean;
  /** Data-Saver Media preference: pauses/skips the canvas entirely. */
  dataSaver: boolean;
  /** `prefers-reduced-motion: reduce`. */
  reducedMotion: boolean;
  /** Touch-only / coarse-pointer devices skip the mouse-reactive layer. */
  coarsePointer: boolean;
  /** `document.visibilityState === "visible"`. */
  visible: boolean;
}

/**
 * Decides whether the ambient canvas may run at all. Every gate must pass;
 * when false the component renders nothing (or a static paused frame).
 */
export function shouldRunAmbient(env: AmbientEnvironment): boolean {
  return Boolean(env.isWeb) && env.ambientMotion && !env.dataSaver && !env.reducedMotion && !env.coarsePointer && env.visible;
}

/** Effective toggle state for Settings copy and defaults on first run. */
export function defaultAmbientForEnvironment(input: { isWeb: boolean; reducedMotion: boolean }): boolean {
  return input.isWeb && !input.reducedMotion;
}

/** DPR clamp so retina displays stay crisp without multiplying fill-rate. */
export function clampAmbientDpr(devicePixelRatio: number | null | undefined): number {
  if (typeof devicePixelRatio !== "number" || !Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) return 1;
  return Math.min(AMBIENT_MAX_DPR, Math.max(1, devicePixelRatio));
}

/** Particle budget scales gently with viewport area and is always hard-capped. */
export function ambientParticleCount(viewportWidth: number, viewportHeight: number): number {
  const width = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
  const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800;
  const area = width * height;
  const scaled = Math.round(AMBIENT_MIN_PARTICLES + Math.sqrt(area) / 180);
  return Math.min(AMBIENT_PARTICLE_CAP, Math.max(AMBIENT_MIN_PARTICLES, scaled));
}

export function clampFrameDelta(deltaMs: number): number {
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return 16.6667;
  return Math.min(AMBIENT_MAX_FRAME_MS, deltaMs);
}

// ---------------------------------------------------------------------------
// Damped spring fireflies
// ---------------------------------------------------------------------------

export interface FireflyBody {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Current spring target in CSS pixels. */
  tx: number;
  ty: number;
  /** Per-particle spring response so fireflies don't move in lockstep. */
  stiffness: number;
  damping: number;
  /** Slow independent drift around the cursor target. */
  phase: number;
  orbit: number;
  orbitSpeed: number;
  size: number;
  alpha: number;
  /** 0..1 warm/cool tint selector. */
  warmth: number;
}

export interface AmbientTarget {
  /** Cursor position in CSS pixels (may be outside bounds on leave). */
  x: number;
  y: number;
  /** 0..1 strength: fades to 0 when the pointer leaves the window. */
  pull: number;
}

export interface AmbientBounds {
  width: number;
  height: number;
}

export function createFireflyBody(
  random: () => number,
  bounds: AmbientBounds,
  index: number,
  target?: AmbientTarget
): FireflyBody {
  const width = Math.max(1, bounds.width);
  const height = Math.max(1, bounds.height);
  const r = () => Math.min(0.999999, Math.max(0, random()));
  const x = r() * width;
  const y = r() * height;
  const orbit = 18 + r() * 64;
  const phase = r() * Math.PI * 2;
  const pull = target?.pull ?? 0;
  return {
    x,
    y,
    vx: 0,
    vy: 0,
    tx: target ? x + (target.x + Math.cos(phase) * orbit - x) * pull : x,
    ty: target ? y + (target.y + Math.sin(phase) * orbit - y) * pull : y,
    // Small stiffness values + critical-ish damping give a soft, never-bouncy drift.
    stiffness: 1.6 + (index % 5) * 0.42 + r() * 0.5,
    damping: 4.6 + r() * 2.8,
    phase,
    orbit,
    orbitSpeed: 0.12 + r() * 0.28,
    size: 1.1 + r() * 2.2,
    alpha: 0.28 + r() * 0.44,
    warmth: r()
  };
}

/**
 * Advances one firefly with a semi-implicit damped spring toward its current
 * target. `dt` is in seconds and already clamped. Keeps velocities bounded so
 * a large cursor jump never flings particles off-screen.
 */
export function stepFirefly(body: FireflyBody, dt: number, bounds: AmbientBounds, target: AmbientTarget, timeSeconds: number): void {
  const width = Math.max(1, bounds.width);
  const height = Math.max(1, bounds.height);
  const pull = Math.min(1, Math.max(0, target.pull));

  // Orbit slowly around the pointer while pulled in; otherwise drift in place.
  const driftAngle = timeSeconds * body.orbitSpeed + body.phase;
  const desiredX = pull > 0
    ? target.x + Math.cos(driftAngle) * body.orbit * pull + Math.cos(driftAngle * 0.37 + body.phase) * 10
    : body.tx;
  const desiredY = pull > 0
    ? target.y + Math.sin(driftAngle * 0.86 + body.phase) * body.orbit * 0.72 * pull + Math.sin(driftAngle * 0.31) * 8
    : body.ty;

  // Smoothly ease the target so releasing the pointer lets particles settle.
  const ease = Math.min(1, dt * (pull > 0 ? 3.4 : 0.9));
  body.tx += (desiredX - body.tx) * ease;
  body.ty += (desiredY - body.ty) * ease;

  const ax = (body.tx - body.x) * body.stiffness - body.vx * body.damping;
  const ay = (body.ty - body.y) * body.stiffness - body.vy * body.damping;
  body.vx += ax * dt;
  body.vy += ay * dt;
  // Soft speed cap (~260 px/s) keeps motion calm even after big jumps.
  const speedSq = body.vx * body.vx + body.vy * body.vy;
  const maxSpeed = 260;
  if (speedSq > maxSpeed * maxSpeed) {
    const scale = maxSpeed / Math.sqrt(speedSq);
    body.vx *= scale;
    body.vy *= scale;
  }
  body.x += body.vx * dt;
  body.y += body.vy * dt;

  // Wrap far off-screen particles back to the opposite edge (e.g. resize).
  if (body.x < -80) body.x = width + 60;
  else if (body.x > width + 80) body.x = -60;
  if (body.y < -80) body.y = height + 60;
  else if (body.y > height + 80) body.y = -60;
}

/** Deterministic PRNG (mulberry32) so parallax star seeds are stable. */
export function createSeededRandom(seed: number): () => number {
  let state = (Math.floor(seed) >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mouse-parallax offset (pixels) from normalized pointer position (-1..1). */
export function parallaxOffset(pointerX: number, pointerY: number, depth: number): { x: number; y: number } {
  return { x: pointerX * depth * 14, y: pointerY * depth * 9 };
}

/** Normalized pointer offset from viewport center, clamped to -1..1. */
export function normalizePointer(clientX: number, clientY: number, width: number, height: number): { x: number; y: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { x: 0, y: 0 };
  const clamp = (value: number) => Math.max(-1, Math.min(1, value));
  return {
    x: clamp((clientX / width) * 2 - 1),
    y: clamp((clientY / height) * 2 - 1)
  };
}
