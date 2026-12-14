/**
 * Ring effects for the simulator's ring preview (programFormat 3: `effect` block and the `countdown`
 * option of the timed blocks, docs/firmware/programs.md §2, §7.11, §7.12; frames: link-protocol.md
 * §2.1). A pure function: the ring's static colours + an effect + the time give the 18 LED colours.
 *
 * The timing (start, end, end frame) follows the firmware; the frames in between are the app's
 * reading of the formulas (linear fills, a cosine for `pulse`).
 */
import { LED_COUNT } from "@reactpod/program-model";

export type Rgb = [number, number, number];

/** `level` is the gauge of the summary block's bar (programs.md §7.7, link-protocol.md §2.1), not an effect block option. */
export type EffectKind = "solid" | "fill" | "drain" | "dim" | "colorShift" | "trafficLight" | "blink" | "pulse" | "spin" | "off" | "level";

/** Effects that repeat every `periodMs`; with a duration they end in a steady `color`. */
const PERIODIC: readonly EffectKind[] = ["blink", "pulse", "spin"];

export type RingEffect = {
  kind: EffectKind;
  color: Rgb;
  /** second colour: background of `fill` / `drain` / `blink` / `spin`, end of `colorShift` */
  color2: Rgb;
  /** the effect is shown from this time on (the block's start + syncStartMs) */
  startAt: number;
  /**
   * End of the effect. A timed effect without end jumps to its end frame; a periodic one is
   * endless.
   */
  endAt?: number;
  periodMs: number;
  /** 0 … 255; `dim` fades from it to dark */
  brightness: number;
  /** `level`: the first `percent` % of the ring in `color`, the rest in `color2` */
  percent?: number;
  /** only these LEDs (central `leds`); the others keep the static colours */
  leds?: readonly number[];
  /**
   * `trafficLight` with `yellowAtMs` / `redAtMs` (format 7, #157): the remaining times at which it turns yellow
   * and red; a missing one is 2/3 resp. 1/3 of the effect (as the firmware, programs.md §7.12)
   */
  trafficAt?: { yellow?: number; red?: number };
  /** a block that draws the ring itself (charge, release): the 18 colours at time t, instead of `kind` */
  frame?: (t: number) => Rgb[];
};

const OFF: Rgb = [0, 0, 0];
const YELLOW: Rgb = [255, 255, 0];
const RED: Rgb = [255, 0, 0];
const GREEN: Rgb = [0, 255, 0];
/** LEDs of the `spin` segment */
const SPIN_LENGTH = 3;

const scale = (c: Rgb, f: number): Rgb => [Math.round(c[0] * f), Math.round(c[1] * f), Math.round(c[2] * f)];
const mix = (a: Rgb, b: Rgb, f: number): Rgb => [
  Math.round(a[0] + (b[0] - a[0]) * f),
  Math.round(a[1] + (b[1] - a[1]) * f),
  Math.round(a[2] + (b[2] - a[2]) * f),
];

/** One frame of the effect itself: LED index → colour (before `leds` and `brightness`). */
function frame(effect: RingEffect, t: number): Rgb[] {
  const { kind, color, color2 } = effect;
  const elapsed = Math.max(0, t - effect.startAt);
  const length = effect.endAt === undefined ? 0 : Math.max(0, effect.endAt - effect.startAt);
  // progress 0 … 1 of a timed effect; without length it is at its end frame
  const p = length > 0 ? Math.min(1, elapsed / length) : 1;
  const period = Math.max(1, effect.periodMs);
  const all = (c: Rgb) => Array.from({ length: LED_COUNT }, () => c);
  // a periodic effect with a duration ends in a steady colour
  if (PERIODIC.includes(kind) && effect.endAt !== undefined && t >= effect.endAt) return all(color);

  switch (kind) {
    case "solid":
      return all(color);
    case "off":
      return all(OFF);
    case "fill": {
      const lit = Math.floor(LED_COUNT * p);
      return Array.from({ length: LED_COUNT }, (_, i) => (i < lit ? color : color2));
    }
    case "drain": {
      const lit = Math.ceil(LED_COUNT * (1 - p));
      return Array.from({ length: LED_COUNT }, (_, i) => (i < lit ? color : color2));
    }
    case "dim":
      return all(scale(color, 1 - p));
    case "colorShift":
      return all(mix(color, color2, p));
    case "trafficLight":
      return all([GREEN, YELLOW, RED][trafficLightPhase(effect.trafficAt, elapsed, length)]!);
    case "blink":
      return all(elapsed % period < period / 2 ? color : color2);
    case "pulse":
      // bright, down to dark, up again; starts with a visible frame
      return all(scale(color, 0.5 * (1 + Math.cos((2 * Math.PI * (elapsed % period)) / period))));
    case "spin": {
      const head = Math.floor((LED_COUNT * (elapsed % period)) / period);
      const out = all(color2);
      for (let k = 0; k < SPIN_LENGTH; k++) out[(head - k + LED_COUNT) % LED_COUNT] = color;
      return out;
    }
    case "level": {
      // the same rounding as the firmware: (percent * 18 + 50) / 100 LEDs, lit from LED 0
      const lit = Math.floor((Math.min(100, effect.percent ?? 0) * LED_COUNT + 50) / 100);
      return Array.from({ length: LED_COUNT }, (_, i) => (i < lit ? color : color2));
    }
  }
}

/**
 * 0 green, 1 yellow, 2 red at `elapsed` of an effect of `length` ms (firmware Protocol::trafficLightPhase):
 * thirds, or the switch points of `yellowAtMs` / `redAtMs` (remaining times, clamped to 0 … length, red not
 * before yellow).
 */
export function trafficLightPhase(at: RingEffect["trafficAt"], elapsed: number, length: number): number {
  if (length <= 0 || elapsed >= length) return 2;
  if (!at || (at.yellow === undefined && at.red === undefined)) return Math.min(2, Math.floor((elapsed * 3) / length));
  const clamp = (v: number) => Math.min(length, Math.max(0, v));
  const yellow = at.yellow === undefined ? Math.floor((length * 2) / 3) : clamp(at.yellow);
  const red = Math.min(yellow, at.red === undefined ? Math.floor(length / 3) : clamp(at.red));
  return elapsed >= length - red ? 2 : elapsed >= length - yellow ? 1 : 0;
}

/** The ring at time `t`: `base` (static colours) until the effect starts, then the effect over it. */
export function renderRing(base: readonly Rgb[], effect: RingEffect | null | undefined, t: number): Rgb[] {
  if (!effect || t < effect.startAt) return [...base];
  const f = effect.frame ? effect.frame(t) : frame(effect, t);
  const level = Math.min(255, Math.max(0, effect.brightness)) / 255;
  return base.map((b, i) => {
    if (effect.leds && !effect.leds.includes(i)) return b;
    return level === 1 ? f[i]! : scale(f[i]!, level);
  });
}

/* ------------------------------------------------------------------ summary bar (programFormat 6) */

/** The bar is empty at twice the target; a measured value always lights one LED (6 % of 18). */
export const BAR_MIN_PERCENT = 6;

/**
 * The summary block's bar (programs.md §7.7, firmware SummaryBlock.cpp): `percent` is 100 at 0 ms, 0 at twice
 * the target and at least BAR_MIN_PERCENT; `band` is green below the target, yellow up to 1.5 times, red slower.
 * The target is read as 1 … 60000 ms.
 */
export function summaryBar(average: number, target: number): { percent: number; band: "green" | "yellow" | "red" } {
  const t = Math.min(60000, Math.max(1, Math.trunc(target)));
  const twice = 2 * t;
  const percent = Math.max(BAR_MIN_PERCENT, average >= twice ? 0 : Math.floor(((twice - average) * 100) / twice));
  const band = average < t ? "green" : average * 2 <= t * 3 ? "yellow" : "red";
  return { percent, band };
}

/* ------------------------------------------------------------------ countdown */

export const COUNTDOWN_STYLES = ["secret", "drain", "fill", "dim", "colorShift", "trafficLight"] as const;

/**
 * The effect of a block's countdown (programs.md §7.12): a timed effect from `startAt` to `endAt`
 * in the lit colour `lit`, on a dark ring; `colorShift` goes on to `endColor`. `secret` has none.
 */
export function countdownEffect(
  style: unknown,
  lit: Rgb,
  endColor: Rgb,
  startAt: number,
  endAt: number,
  trafficAt?: RingEffect["trafficAt"],
): RingEffect | null {
  if (typeof style !== "string" || style === "secret" || !(COUNTDOWN_STYLES as readonly string[]).includes(style)) return null;
  if (endAt <= startAt) return null; // no time limit, no countdown
  return {
    kind: style as EffectKind,
    color: lit,
    color2: style === "colorShift" ? endColor : OFF,
    startAt,
    endAt,
    periodMs: 500,
    brightness: 255,
    ...(style === "trafficLight" && trafficAt && (trafficAt.yellow !== undefined || trafficAt.red !== undefined) ? { trafficAt } : {}),
  };
}

/* ------------------------------------------------------------------ charge, release (programFormat 3) */

export const CHARGE_STYLES = ["fill", "brightness", "trafficLight", "colorShift"] as const;
export type ChargeStyle = (typeof CHARGE_STYLES)[number];

/** The `full` flash of a charge (programs.md 7.13): 600 ms, 200 ms period, dark afterwards. */
export const FULL_FLASH_STEP_MS = 100;
export const FULL_FLASH_MS = 600;
/** `brightness` fades from this (of 255) to full */
export const CHARGE_MIN_BRIGHTNESS = 40;

const solid = (c: Rgb): Rgb[] => Array.from({ length: LED_COUNT }, () => c);

/**
 * The ring of a `charge` block at a charge level 0 … 1 (programs.md 7.13): `fill` lights LED n at n/18 of the
 * charge in `color` (dark at 0), `brightness` fades `color` from 40 to 255, `trafficLight` goes green, yellow,
 * red in thirds, `colorShift` blends `color` into `color2`.
 */
export function chargeRing(style: unknown, level: number, color: Rgb, color2: Rgb): Rgb[] {
  const p = Math.min(1, Math.max(0, Number.isFinite(level) ? level : 0));
  switch (style) {
    case "brightness":
      return solid(scale(color, (CHARGE_MIN_BRIGHTNESS + (255 - CHARGE_MIN_BRIGHTNESS) * p) / 255));
    case "trafficLight":
      return solid([GREEN, YELLOW, RED][Math.min(2, Math.floor(p * 3))]!);
    case "colorShift":
      return solid(mix(color, color2, p));
    default: {
      const lit = Math.floor(LED_COUNT * p + 1e-9);
      return Array.from({ length: LED_COUNT }, (_, i) => (i < lit ? color : OFF));
    }
  }
}

/** The colour a full charge flashes in: `color`; `trafficLight` red; `colorShift` `color2`. */
export function fullColor(style: unknown, color: Rgb, color2: Rgb): Rgb {
  return style === "trafficLight" ? RED : style === "colorShift" ? color2 : color;
}

/** The ring flashes when a charge is full: `elapsed` ms since it was reached; dark after `FULL_FLASH_MS`. */
export function fullFlashRing(color: Rgb, elapsed: number): Rgb[] {
  if (elapsed >= FULL_FLASH_MS) return solid(OFF);
  return solid(Math.floor(Math.max(0, elapsed) / FULL_FLASH_STEP_MS) % 2 === 0 ? color : OFF);
}

/** The ring of a `release` block: `holdColor` while it waits for the hold, `heldColor` once held, `goColor` after the switch. */
export function releaseRing(phase: "waiting" | "held" | "go", colors: { hold: Rgb; held: Rgb; go: Rgb }): Rgb[] {
  return solid(phase === "go" ? colors.go : phase === "held" ? colors.held : colors.hold);
}
