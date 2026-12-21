import { useEffect, useRef, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import {
  ambientParticleCount,
  clampAmbientDpr,
  clampFrameDelta,
  createFireflyBody,
  createSeededRandom,
  normalizePointer,
  parallaxOffset,
  shouldRunAmbient,
  stepFirefly,
  type FireflyBody
} from "../services/ambient-config";
import { useOptionalPreferences } from "../services/preferences";

/**
 * Desktop-web ambient layer: soft layered stars, distant dust and warm
 * golden fireflies that drift and orbit near the cursor using damped spring
 * physics, over a subtle parallax starfield.
 *
 * Performance contract:
 * - ONE fixed, pointer-events:none canvas at z-index 0; all app content sits
 *   above it, so clicks, scrolling, selection and inputs are never blocked.
 * - Zero React state updates on mouse move — the pointer lives in a mutable ref
 *   and is read inside the requestAnimationFrame loop.
 * - Particle count and DPR are hard-capped; sprites are pre-rendered once.
 * - Auto-skips on native, when Data-Saver or Ambient Motion is off, when the
 *   user prefers reduced motion, on touch-only devices and while the tab is
 *   hidden.
 */

const STAR_COUNT = 84;
const DUST_COUNT = 14;

interface Star {
  x: number;
  y: number;
  radius: number;
  baseAlpha: number;
  twinkleSpeed: number;
  twinklePhase: number;
  depth: number;
  warm: boolean;
}

interface Dust {
  x: number;
  y: number;
  radius: number;
  alpha: number;
  depth: number;
  phase: number;
  drift: number;
}

interface PointerState {
  clientX: number;
  clientY: number;
  inside: boolean;
  /** Smoothed -1..1 normalized pointer used for parallax. */
  nx: number;
  ny: number;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function isCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}

/** Warm firefly sprite pre-rendered once so the loop only uses drawImage. */
function createFireflySprite(warm: boolean): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const size = 64;
  const sprite = document.createElement("canvas");
  sprite.width = size;
  sprite.height = size;
  const ctx = sprite.getContext("2d");
  if (!ctx) return null;
  const center = size / 2;
  const gradient = ctx.createRadialGradient(center, center, 0, center, center, center);
  if (warm) {
    gradient.addColorStop(0, "rgba(255, 246, 200, 1)");
    gradient.addColorStop(0.18, "rgba(255, 224, 130, 0.9)");
    gradient.addColorStop(0.46, "rgba(250, 204, 82, 0.34)");
    gradient.addColorStop(1, "rgba(250, 204, 82, 0)");
  } else {
    gradient.addColorStop(0, "rgba(255, 250, 235, 0.95)");
    gradient.addColorStop(0.22, "rgba(240, 224, 180, 0.6)");
    gradient.addColorStop(0.5, "rgba(214, 196, 255, 0.2)");
    gradient.addColorStop(1, "rgba(214, 196, 255, 0)");
  }
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  return sprite;
}

export function AmbientBackground() {
  const hostRef = useRef<unknown>(null);
  const prefsContext = useOptionalPreferences();
  const dataSaver = prefsContext?.prefs.dataSaver ?? false;
  const ambientMotion = prefsContext?.prefs.ambientMotion ?? true;
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [coarsePointer, setCoarsePointer] = useState(isCoarsePointer);
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");

  // Re-evaluate accessibility preferences if the OS setting changes live.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const pointerQuery = window.matchMedia("(pointer: coarse)");
    const onMotion = () => setReducedMotion(motionQuery.matches);
    const onPointer = () => setCoarsePointer(pointerQuery.matches);
    motionQuery.addEventListener?.("change", onMotion);
    pointerQuery.addEventListener?.("change", onPointer);
    return () => {
      motionQuery.removeEventListener?.("change", onMotion);
      pointerQuery.removeEventListener?.("change", onPointer);
    };
  }, []);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const onVisibility = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  const active = Platform.OS === "web" && shouldRunAmbient({
    isWeb: true,
    ambientMotion,
    dataSaver,
    reducedMotion,
    coarsePointer,
    visible
  });

  useEffect(() => {
    if (!active) return;
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host || typeof document === "undefined" || typeof window === "undefined") return;

    // Fixed host layer: never scrolls, never intercepts pointer events.
    host.style.position = "fixed";
    host.style.inset = "0";
    host.style.zIndex = "0";
    host.style.pointerEvents = "none";
    host.style.overflow = "hidden";

    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.position = "absolute";
    canvas.style.inset = "0";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.pointerEvents = "none";
    canvas.style.zIndex = "0";
    canvas.style.display = "block";
    host.appendChild(canvas);
    const ctx = canvas.getContext("2d", { alpha: true });

    if (!ctx) {
      canvas.remove();
      return;
    }

    let width = Math.max(1, window.innerWidth);
    let height = Math.max(1, window.innerHeight);
    let dpr = clampAmbientDpr(window.devicePixelRatio);
    let stars: Star[] = [];
    let dust: Dust[] = [];
    let fireflies: FireflyBody[] = [];

    const warmSprite = createFireflySprite(true);
    const coolSprite = createFireflySprite(false);

    const buildScene = () => {
      const sceneRandom = createSeededRandom(0x51f15e);
      stars = Array.from({ length: STAR_COUNT }, () => ({
        x: sceneRandom() * width,
        y: sceneRandom() * height,
        radius: 0.45 + sceneRandom() * 1.15,
        baseAlpha: 0.16 + sceneRandom() * 0.42,
        twinkleSpeed: 0.35 + sceneRandom() * 1.2,
        twinklePhase: sceneRandom() * Math.PI * 2,
        depth: 0.15 + sceneRandom() * 0.85,
        warm: sceneRandom() > 0.72
      }));
      dust = Array.from({ length: DUST_COUNT }, () => ({
        x: sceneRandom() * width,
        y: sceneRandom() * height,
        radius: 70 + sceneRandom() * 150,
        alpha: 0.018 + sceneRandom() * 0.03,
        depth: 0.35 + sceneRandom() * 0.65,
        phase: sceneRandom() * Math.PI * 2,
        drift: 0.03 + sceneRandom() * 0.05
      }));
      const count = ambientParticleCount(width, height);
      fireflies = Array.from({ length: count }, (_, index) => createFireflyBody(sceneRandom, { width, height }, index));
    };

    const resize = () => {
      width = Math.max(1, window.innerWidth);
      height = Math.max(1, window.innerHeight);
      dpr = clampAmbientDpr(window.devicePixelRatio);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      buildScene();
    };
    resize();

    const pointer: PointerState = { clientX: width * 0.5, clientY: height * 0.42, inside: false, nx: 0, ny: 0 };
    const target = { x: width * 0.5, y: height * 0.42, pull: 0 };

    const onPointerMove = (event: PointerEvent) => {
      // Mutable ref only — never triggers a React render.
      pointer.clientX = event.clientX;
      pointer.clientY = event.clientY;
      pointer.inside = true;
    };
    const onPointerLeave = () => {
      pointer.inside = false;
    };
    const onPointerEnd = () => {
      pointer.inside = false;
    };
    // Passive listeners so scrolling is never delayed.
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerdown", onPointerMove, { passive: true });
    document.addEventListener("pointerleave", onPointerLeave, { passive: true });
    window.addEventListener("blur", onPointerEnd, { passive: true });
    window.addEventListener("resize", resize, { passive: true });

    let raf = 0;
    let lastTime = 0;
    let elapsed = 0;

    const frame = (now: number) => {
      raf = window.requestAnimationFrame(frame);
      if (lastTime === 0) lastTime = now;
      const dtMs = clampFrameDelta(now - lastTime);
      lastTime = now;
      const dt = dtMs / 1000;
      elapsed += dt;

      // Smooth the pointer pull + parallax offsets (frame-rate independent).
      const ease = 1 - Math.exp(-dt * 3.2);
      const desiredPull = pointer.inside ? 1 : 0;
      target.pull += (desiredPull - target.pull) * ease;
      if (pointer.inside) {
        target.x += (pointer.clientX - target.x) * ease;
        target.y += (pointer.clientY - target.y) * ease;
      }
      const normalized = normalizePointer(pointer.inside ? pointer.clientX : width / 2, pointer.inside ? pointer.clientY : height / 2, width, height);
      pointer.nx = normalized.x;
      pointer.ny = normalized.y;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // Distant glowing dust/horizon clouds — very low opacity, gentle parallax.
      for (const cloud of dust) {
        const offset = parallaxOffset(pointer.nx, pointer.ny, cloud.depth);
        const breathe = 0.82 + Math.sin(elapsed * cloud.drift * 2 + cloud.phase) * 0.18;
        const cx = cloud.x + offset.x + Math.sin(elapsed * cloud.drift + cloud.phase) * 26;
        const cy = cloud.y + offset.y + Math.cos(elapsed * cloud.drift * 0.8 + cloud.phase) * 16;
        const gradient = ctx.createRadialGradient(cx, cy, 0, cx, cy, cloud.radius);
        // Cool violet upper dust, warm gold near the lower horizon.
        const warmCloud = cloud.y > height * 0.62;
        gradient.addColorStop(0, warmCloud ? `rgba(255, 205, 110, ${cloud.alpha * 1.15 * breathe})` : `rgba(150, 130, 255, ${cloud.alpha * breathe})`);
        gradient.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.fillStyle = gradient;
        ctx.fillRect(cx - cloud.radius, cy - cloud.radius, cloud.radius * 2, cloud.radius * 2);
      }

      // Layered stars with twinkle + depth-based parallax.
      for (const star of stars) {
        const offset = parallaxOffset(pointer.nx, pointer.ny, star.depth);
        const x = star.x + offset.x;
        const y = star.y + offset.y;
        const twinkle = 0.68 + 0.32 * Math.sin(elapsed * star.twinkleSpeed + star.twinklePhase);
        const alpha = star.baseAlpha * twinkle;
        if (alpha <= 0.01) continue;
        ctx.beginPath();
        ctx.fillStyle = star.warm ? `rgba(255, 226, 160, ${alpha})` : `rgba(226, 222, 255, ${alpha})`;
        ctx.arc(x, y, star.radius, 0, Math.PI * 2);
        ctx.fill();
      }

      // Fireflies: damped springs orbiting near the cursor.
      ctx.globalCompositeOperation = "lighter";
      for (const body of fireflies) {
        stepFirefly(body, dt, { width, height }, target, elapsed);
        const offset = parallaxOffset(pointer.nx, pointer.ny, 0.55);
        const flicker = 0.62 + 0.38 * Math.sin(elapsed * (0.8 + body.warmth * 1.3) + body.phase * 3);
        const halo = body.size * 9.5;
        const drawSize = halo * (0.92 + 0.08 * flicker);
        const sprite = body.warmth > 0.28 ? warmSprite : coolSprite;
        if (!sprite) continue;
        ctx.globalAlpha = Math.min(0.9, body.alpha * flicker * (0.55 + 0.45 * target.pull));
        ctx.drawImage(sprite, body.x + offset.x - drawSize / 2, body.y + offset.y - drawSize / 2, drawSize, drawSize);
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    };

    raf = window.requestAnimationFrame(frame);

    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onPointerMove);
      document.removeEventListener("pointerleave", onPointerLeave);
      window.removeEventListener("blur", onPointerEnd);
      window.removeEventListener("resize", resize);
      canvas.remove();
      void hostRef;
    };
  }, [active]);

  if (Platform.OS !== "web" || !active) return null;

  return <View ref={hostRef as never} pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={styles.host} />;
}

const styles = StyleSheet.create({
  host: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 0,
    pointerEvents: "none"
  }
});
