/**
 * The block engine, ported from the firmware (src/BlockManager, src/Block/*) for the simulator
 * (docs/app/spec.md §8). Semantics: docs/firmware/programs.md §7, program format 2 (timers §7.9,
 * `repeat` §7.10). Deterministic: simulated time in whole ms, random
 * numbers from a seeded generator, one engine pass per simulated ms.
 *
 * Pod ids as on the pod (programs.md §1.3): peripherals 0 … n−1, the central n.
 * Radio timing is not modelled: commands and presses arrive at once.
 */
import { blockType } from "@reactpod/program-model";
import { colorToRgb } from "@reactpod/program-model";
import { LED_COUNT } from "@reactpod/program-model";
import { isObject } from "@reactpod/program-model";
import type { ResolvedProgram } from "@reactpod/program-model";
import { createRandom, type Random } from "./random";
import { EFFECTS } from "@reactpod/program-model";
import { chargeRing, countdownEffect, fullColor, fullFlashRing, releaseRing, renderRing, summaryBar, type EffectKind, type RingEffect, type Rgb } from "./ringEffects";

export const MAX_STEPS_PER_PASS = 32;
const DEBOUNCE_MS = 20;
const MAX_MULTI_PODS = 31;

export type { Rgb };
const OFF: Rgb = [0, 0, 0];

export type LogKind = "enter" | "result" | "summary" | "end" | "info";
export type LogEntry = { t: number; kind: LogKind; text: string; block?: string };

export type Measurement = { t: number; metric: string; pod: number; ms: number };

type Value = number | string | undefined;
type PortResult = string | "running";

/* ------------------------------------------------------------------ context */

class Variables {
  readonly values = new Map<string, number>();
  get(name: string): number {
    if (!this.values.has(name)) this.values.set(name, 0); // like VariableManager::resolve
    return this.values.get(name)!;
  }
  set(name: string, value: number) {
    this.values.set(name, Math.trunc(value));
  }
  /** a value field: number, variable name, or undefined (not set) */
  read(value: Value): number {
    if (typeof value === "number") return Math.trunc(value);
    if (typeof value === "string") return this.get(value);
    return 0;
  }
}

class Button {
  pressCount = 0;
  down = false;
  lastPressTime = 0;
  lastHeldMs = 0;
  releaseCount = 0;
  lastReleaseTime = 0;
  /** `releaseCount` when the last press happened: a release after it ends that hold */
  releaseCountAtPress = 0;
  private lastEdge = -Infinity;

  press(now: number) {
    if (this.down || now - this.lastEdge < DEBOUNCE_MS) return false;
    this.down = true;
    this.pressCount++;
    this.lastPressTime = now;
    this.releaseCountAtPress = this.releaseCount;
    this.lastEdge = now;
    return true;
  }
  release(now: number) {
    if (!this.down) return;
    this.down = false;
    this.lastHeldMs = now - this.lastPressTime;
    this.releaseCount++;
    this.lastReleaseTime = now;
    this.lastEdge = now;
  }
}

export type PeripheralState = "ready" | "scheduled" | "active" | "done";

type Peripheral = {
  state: PeripheralState;
  color: Rgb;
  mode: "hit" | "avoid";
  cmdSeq: number;
  colorActive: Rgb;
  colorAfter: Rgb;
  startAt: number;
  activatedAt: number;
  button: Button;
  /** ring effect (effect block, countdown) over `color`; ARM, RESET and a press replace it */
  effect: RingEffect | null;
  /** toggle activation (link protocol revision 3): the pod flips on its own and stays armed */
  toggle?: ToggleState;
};

/** Owners of the toggle block: team A, team B, nobody (link-protocol.md §2.3). */
export const OWNER_A = 0;
export const OWNER_B = 1;
export const OWNER_NONE = 2;

type ToggleState = {
  owner: number;
  flips: number;
  cooldownMs: number;
  lastFlipAt: number;
  colors: [Rgb, Rgb];
  /** the waiting effect (countdown over the game) in the colour of the owner, or null */
  waiting: ((color: Rgb) => RingEffect | null) | null;
};

type PodEvent = {
  podId: number;
  cmdSeq: number;
  avoidHit: boolean;
  reactionMs: number;
  /** only toggle activations: the owner after the press and the flips since the ARM; `at` = receive time */
  toggle?: { owner: number; flipCount: number; at: number };
};

type ArmCommand = {
  mode: "hit" | "avoid";
  colorActive: Rgb;
  colorAfter?: Rgb;
  startAt?: number;
  /** countdown over the time limit, builds the effect from the time the pod lights */
  countdown?: (litAt: number) => RingEffect | null;
  /** PodMode TOGGLE: `colorActive` is team A, `colorAfter` team B */
  toggle?: { startOwner: number; cooldownMs: number; waiting: ((color: Rgb) => RingEffect | null) | null };
};

/** The peripherals as the central's IPodNetwork sees them. */
class Network {
  readonly pods: Peripheral[];
  private seq = 0;
  private readonly events: PodEvent[] = [];

  constructor(count: number) {
    this.pods = Array.from({ length: count }, () => ({
      state: "ready",
      color: OFF,
      mode: "hit",
      cmdSeq: 0,
      colorActive: OFF,
      colorAfter: OFF,
      startAt: 0,
      activatedAt: 0,
      button: new Button(),
      effect: null,
    }));
  }

  get podCount() {
    return this.pods.length;
  }

  /** latest start time of pods that are still waiting to light */
  get scheduledUntil(): number | undefined {
    const times = this.pods.filter((p) => p.state === "scheduled").map((p) => p.startAt);
    return times.length ? Math.max(...times) : undefined;
  }

  arm(id: number, command: ArmCommand, now: number): number {
    const pod = this.pods[id]!;
    pod.cmdSeq = ++this.seq;
    pod.mode = command.mode;
    pod.colorActive = command.colorActive;
    pod.colorAfter = command.colorAfter ?? OFF;
    const litAt = command.startAt !== undefined && command.startAt > now ? command.startAt : now;
    pod.effect = command.countdown?.(litAt) ?? null;
    pod.toggle = command.toggle
      ? {
          owner: command.toggle.startOwner,
          flips: 0,
          cooldownMs: command.toggle.cooldownMs,
          lastFlipAt: 0,
          colors: [command.colorActive, command.colorAfter ?? OFF],
          waiting: command.toggle.waiting,
        }
      : undefined;
    if (command.startAt !== undefined && command.startAt > now) {
      pod.state = "scheduled";
      pod.startAt = command.startAt;
      pod.color = OFF;
    } else {
      this.activate(pod, now);
    }
    return pod.cmdSeq;
  }

  reset(id: number) {
    const pod = this.pods[id];
    if (!pod) return;
    pod.state = "ready";
    pod.color = OFF;
    pod.effect = null;
    pod.toggle = undefined;
  }

  /** an `effect` block aimed at a peripheral */
  setEffect(id: number, effect: RingEffect) {
    const pod = this.pods[id];
    if (pod) pod.effect = effect;
  }

  tick(now: number) {
    for (const pod of this.pods) if (pod.state === "scheduled" && now >= pod.startAt) this.activate(pod, now);
  }

  /** a press on a peripheral: only an active pod reports it (PeripheralRole, State::ACTIVE) */
  press(id: number, now: number) {
    const pod = this.pods[id];
    if (!pod || !pod.button.press(now) || pod.state !== "active") return;
    if (pod.toggle) {
      this.flip(pod, pod.toggle, id, now);
      return;
    }
    pod.color = pod.colorAfter;
    pod.effect = null; // a press stops the countdown
    pod.state = "done";
    this.events.push({ podId: id, cmdSeq: pod.cmdSeq, avoidHit: pod.mode === "avoid", reactionMs: now - pod.activatedAt });
  }

  release(id: number, now: number) {
    this.pods[id]?.button.release(now);
  }

  poll(): PodEvent | undefined {
    return this.events.shift();
  }

  /** PeripheralRole::runToggle: flip unless the cooldown since the last flip has not passed; PRESSED carries the absolute owner */
  private flip(pod: Peripheral, toggle: ToggleState, id: number, now: number) {
    if (toggle.flips > 0 && now - toggle.lastFlipAt < toggle.cooldownMs) return;
    toggle.lastFlipAt = now;
    toggle.flips++;
    toggle.owner = toggle.owner === OWNER_A ? OWNER_B : OWNER_A;
    this.showOwner(pod, toggle);
    this.events.push({
      podId: id,
      cmdSeq: pod.cmdSeq,
      avoidHit: false,
      reactionMs: now - pod.activatedAt,
      toggle: { owner: toggle.owner, flipCount: toggle.flips, at: now },
    });
  }

  /** the ring in the colour of the owner; a countdown goes on across flips (same start time) */
  private showOwner(pod: Peripheral, toggle: ToggleState) {
    const color = toggle.owner === OWNER_NONE ? OFF : toggle.colors[toggle.owner]!;
    pod.color = color;
    pod.effect = toggle.waiting?.(color) ?? null;
  }

  private activate(pod: Peripheral, now: number) {
    pod.state = "active";
    pod.color = pod.colorActive;
    pod.activatedAt = now;
    if (pod.toggle) this.showOwner(pod, pod.toggle);
  }
}

export type Stats = { count: number; average: number; best: number; worst: number };

function summarize(values: readonly number[]): Stats {
  const count = values.length;
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    count,
    average: count ? Math.trunc(sum / count) : 0,
    best: count ? Math.min(...values) : 0,
    worst: count ? Math.max(...values) : 0,
  };
}

/** Measurement log of a communicate report: at most this many values are listed (programs.md §7.16). */
const REPORT_LOG_LIMIT = 48;
/** Reports the central keeps until they are acknowledged (programs.md §7.16). */
const REPORT_BUFFER = 8;

class Results {
  private readonly metrics = new Map<string, number[]>();
  readonly all: Measurement[] = [];
  /** since the last report: the first values in order (listed in the report) … */
  private periodLog: Measurement[] = [];
  /** … values beyond the log (counted in valuesDropped, still in the stats) */
  private periodDropped = 0;
  /** every value since the last report, per metric, for the report's stats */
  private readonly periodValues = new Map<string, number[]>();

  record(t: number, metric: string, pod: number, ms: number) {
    this.metrics.set(metric, [...(this.metrics.get(metric) ?? []), ms]);
    this.all.push({ t, metric, pod, ms });
    this.periodValues.set(metric, [...(this.periodValues.get(metric) ?? []), ms]);
    if (this.periodLog.length < REPORT_LOG_LIMIT) this.periodLog.push({ t, metric, pod, ms });
    else this.periodDropped++;
  }
  stats(metric: string): Stats {
    return summarize(this.metrics.get(metric) ?? []);
  }
  reset(metric: string) {
    this.metrics.delete(metric);
  }
  names() {
    return [...this.metrics.keys()];
  }
  /**
   * The period of a report (programs.md §7.16 steps 1 and 2): the listed values (empty or missing
   * `metrics` = all), the stats per listed metric with values, the dropped count; then the log is cleared.
   */
  takePeriod(metrics: readonly string[] | undefined): { values: Measurement[]; stats: Record<string, Stats>; dropped: number } {
    const listed = (metric: string) => !metrics || metrics.length === 0 || metrics.includes(metric);
    const values = this.periodLog.filter((m) => listed(m.metric));
    const stats: Record<string, Stats> = {};
    for (const [metric, list] of this.periodValues) if (listed(metric) && list.length > 0) stats[metric] = summarize(list);
    const dropped = this.periodDropped;
    this.periodLog = [];
    this.periodDropped = 0;
    this.periodValues.clear();
    return { values, stats, dropped };
  }
}

export type Report = {
  id: number;
  program: string;
  setId: string;
  athlete?: string;
  cycle: number;
  startMs: number;
  endMs: number;
  values: Measurement[];
  stats: Record<string, Stats>;
  vars: Record<string, number>;
  valuesDropped?: number;
};

/** The central's report buffer (programs.md §7.16): RAM, ids count from 1 and are not reused until a reboot. */
class Reports {
  readonly pending: Report[] = [];
  dropped = 0;
  private nextId = 1;
  private cycle = 0;
  /** time of the previous report, or of the program start */
  private since = 0;

  constructor(
    private readonly program: string,
    private readonly setId: string,
    private readonly athlete: string,
  ) {}

  /** A program start: the cycles and the start of the first report begin again; the buffer stays. */
  start() {
    this.cycle = 0;
    this.since = 0;
  }

  build(now: number, period: ReturnType<Results["takePeriod"]>, vars: Record<string, number>): Report {
    const report: Report = {
      id: this.nextId++,
      program: this.program,
      setId: this.setId,
      ...(this.athlete ? { athlete: this.athlete } : {}),
      cycle: ++this.cycle,
      startMs: this.since,
      endMs: now,
      values: period.values,
      stats: period.stats,
      vars,
      ...(period.dropped > 0 ? { valuesDropped: period.dropped } : {}),
    };
    this.since = now;
    this.pending.push(report);
    if (this.pending.length > REPORT_BUFFER) {
      this.pending.shift();
      this.dropped++;
    }
    return report;
  }

  /** `ack`: removes the report and all older ones. */
  ack(reportId: number) {
    while (this.pending.length > 0 && this.pending[0]!.id <= reportId) this.pending.shift();
  }
}

type Ctx = {
  now: () => number;
  vars: Variables;
  button: Button;
  leds: Rgb[];
  /** effect on the central's ring over `leds`; led, RESET and a press replace it */
  effect: RingEffect | null;
  network: Network;
  results: Results;
  random: Random;
  centralPodId: number;
  reports: Reports;
  /** a paused block is entered again (restartCurrentBlock): no second report (programs.md §7.16) */
  resuming: boolean;
  log: (kind: LogKind, text: string) => void;
};

/** A client command answering a waiting communicate block (config-api.md §5 `command`). */
export type Command = "continue" | "repeat" | "stop";

/** What a client sees of a waiting communicate block: its report and the editable variables. */
export type CommunicateView = {
  block: string;
  report: Report;
  editable: Record<string, { min: number; max: number; value: number }>;
};

export type SetVariablesError = "not_ready" | "not_editable" | "out_of_range";

/* ------------------------------------------------------------------ blocks */

type SimBlock = {
  name: string;
  type: string;
  /** port name → target block name */
  targets: Record<string, string | undefined>;
  /** port 0 is the fallback when it is "next" */
  ports: readonly string[];
  /** timer names of `timerStart` / `timerStop` (programs.md §7.9) */
  timerStart?: string;
  timerStop?: string;
  /** state kept across entries is reset when the program starts (Block::onProgramStart) */
  programStart?: () => void;
  enter: (ctx: Ctx) => void;
  /** the block is left (BlockManager: exit) */
  exit?: (ctx: Ctx) => void;
  execute: (ctx: Ctx) => PortResult;
  /** time at which the block ends by itself (delay, timeout), for "skip wait" */
  deadline?: (ctx: Ctx) => number | undefined;
  /** ends the block through its timeout now (skip wait without a deadline) */
  forceTimeout?: (ctx: Ctx) => PortResult;
  /** time at which the block still lights pods without any input (syncStartMs) */
  pendingLight?: () => number | undefined;
  /** toggle: owner and flips of the central while the game runs */
  centralToggle?: () => { owner: number; flips: number } | null;
  /** communicate: a client command answers the waiting block; false when nothing waits */
  command?: (name: Command) => boolean;
  /** communicate: the waiting block's report and editable variables, null when nothing waits */
  view?: (ctx: Ctx) => CommunicateView | null;
};

/** `metrics` / `vars` of a communicate block: a list of names (the model limits it to 8). */
function nameList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((n): n is string => typeof n === "string") : [];
}

/** `editable` of a communicate block: variable name → { min, max } (integers). */
function editableOf(value: unknown): Record<string, { min: number; max: number }> {
  const out: Record<string, { min: number; max: number }> = {};
  if (!isObject(value)) return out;
  for (const [name, range] of Object.entries(value)) {
    if (isObject(range) && Number.isInteger(range.min) && Number.isInteger(range.max)) out[name] = { min: range.min as number, max: range.max as number };
  }
  return out;
}

const randomBetween = (random: Random, min: number, max: number) => {
  const lo = Math.max(0, min);
  return max <= lo ? lo : lo + random.below(max - lo + 1);
};

function remoteColor(value: unknown, fallback: Rgb): Rgb {
  return value === undefined || value === null ? fallback : colorToRgb(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

const WHITE: Rgb = [255, 255, 255];

/** Freezes the central's effect in the frame it shows now (a block that is left stops its countdown, the ring keeps the last frame). */
function freezeEffect(ctx: Ctx, own: RingEffect | null) {
  if (!own || ctx.effect !== own) return;
  const frame = renderRing(ctx.leds, ctx.effect, ctx.now());
  frame.forEach((c, i) => (ctx.leds[i] = c));
  ctx.effect = null;
}

/**
 * `countdown`, `countdownColor`, `countdownFrom` of a timed block (programs.md §2 Countdown, §7.12, program
 * format 3). `secret` or a missing field gives no effect: the block behaves exactly as in format 1 and 2.
 */
function countdownOf(raw: Record<string, unknown>) {
  const style = typeof raw.countdown === "string" && raw.countdown !== "secret" ? raw.countdown : null;
  const end = remoteColor(raw.countdownColor, colorToRgb("red"));
  // trafficLight switch points (format 7, #157): remaining times, read when the countdown starts
  const thresholds = (vars: Variables) => ({
    yellow: raw.yellowAtMs === undefined ? undefined : vars.read(raw.yellowAtMs as Value),
    red: raw.redAtMs === undefined ? undefined : vars.read(raw.redAtMs as Value),
  });
  return {
    style,
    /** start colour of `delay` and `button`, which have no lit colour of their own */
    from: remoteColor(raw.countdownFrom, colorToRgb("green")),
    /**
     * the countdown from `startAt` to `endAt` in `lit`, or null (secret, no time limit). `totalMs`
     * (`countdownTotalMs`, format 7, #156) longer than the time: the effect runs over `totalMs` and started
     * that much before `endAt`, so it begins part-way and still ends with the time limit (programs.md §7.12)
     */
    effect: (vars: Variables, lit: Rgb, startAt: number, endAt: number, totalMs = 0): RingEffect | null =>
      style ? countdownEffect(style, lit, end, totalMs > endAt - startAt ? endAt - totalMs : startAt, endAt, thresholds(vars)) : null,
  };
}

/** Rings an `effect` block or a `delay` countdown is aimed at (`target`, programs.md §7.11). */
function effectTargets(ctx: Ctx, target: unknown): { central: boolean; pods: number[] } {
  const all = Array.from({ length: ctx.network.podCount }, (_, i) => i);
  if (target === undefined || target === "central") return { central: true, pods: [] };
  if (target === "all") return { central: true, pods: all };
  if (target === "peripherals") return { central: false, pods: all };
  const id = ctx.vars.read(target as Value) & 0xff;
  if (id === ctx.centralPodId) return { central: true, pods: [] };
  return { central: false, pods: id < ctx.network.podCount ? [id] : [] };
}

/* ------------------------------------------------------------------ hold (charge, release) */

/** The button a hold block watches: the central's own or a peripheral's (programs.md 7.13). null = cannot take part. */
type HoldTarget = { podId: number; central: boolean; button: Button };

function holdTarget(ctx: Ctx, pod: unknown): HoldTarget | null {
  if (pod === undefined || pod === "central") return { podId: ctx.centralPodId, central: true, button: ctx.button };
  const id = ctx.vars.read(pod as Value) & 0xff;
  if (id === ctx.centralPodId) return { podId: id, central: true, button: ctx.button };
  const peripheral = ctx.network.pods[id];
  return peripheral ? { podId: id, central: false, button: peripheral.button } : null;
}

function showRing(ctx: Ctx, target: HoldTarget, effect: RingEffect) {
  if (target.central) ctx.effect = effect;
  else ctx.network.setEffect(target.podId, effect);
}

/** The pod / the central's ring is reset (dark). */
function resetRing(ctx: Ctx, target: HoldTarget) {
  if (target.central) {
    ctx.leds.fill(OFF);
    ctx.effect = null;
  } else ctx.network.reset(target.podId);
}

/** A ring drawn by a function of the time. */
const frameEffect = (frame: (t: number) => Rgb[], startAt = 0): RingEffect => ({
  kind: "solid",
  color: OFF,
  color2: OFF,
  startAt,
  periodMs: 500,
  brightness: 255,
  frame,
});

/**
 * The start and the end of a hold on a button (HoldSession): a hold starts at a press edge after the entry; with
 * `allowHeld` a button that is down on entry starts it at the entry.
 */
class HoldWatch {
  started = false;
  /** start of the hold */
  at = 0;
  private pressSeen = 0;
  private releaseBase = 0;

  constructor(private readonly button: Button) {}

  enter(now: number, allowHeld: boolean) {
    this.pressSeen = this.button.pressCount;
    this.started = false;
    if (allowHeld && this.button.down) this.begin(now);
  }

  private begin(at: number) {
    this.started = true;
    this.at = at;
    this.releaseBase = this.button.releaseCountAtPress;
  }

  /** a hold starts now (a press edge since the last call) */
  poll(): boolean {
    if (this.started || this.button.pressCount === this.pressSeen) return false;
    this.pressSeen = this.button.pressCount;
    this.begin(this.button.lastPressTime);
    return true;
  }

  /** the release edge that ends the hold, once */
  released(): number | undefined {
    if (!this.started || this.button.releaseCount <= this.releaseBase) return undefined;
    return this.button.lastReleaseTime;
  }

  /** the hold is over, wait for the next press */
  rearm() {
    this.started = false;
    this.pressSeen = this.button.pressCount;
  }
}

function createBlock(raw: Record<string, unknown>): SimBlock | null {
  const def = blockType(raw.type);
  if (!def || typeof raw.name !== "string") return null;
  const targets: Record<string, string | undefined> = {};
  for (const port of def.ports) targets[port] = typeof raw[port] === "string" ? (raw[port] as string) : undefined;
  const base = { name: raw.name, type: def.type, targets, ports: def.ports, timerStart: str(raw.timerStart), timerStop: str(raw.timerStop) };
  const v = (field: string) => raw[field] as Value;

  switch (def.type) {
    case "led": {
      const color = colorToRgb(raw.color);
      const leds = Array.isArray(raw.leds) ? raw.leds.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < LED_COUNT) : null;
      return {
        ...base,
        enter: () => undefined,
        execute: (ctx) => {
          for (let i = 0; i < LED_COUNT; i++) if (!leds || leds.includes(i)) ctx.leds[i] = color;
          ctx.effect = null;
          return "next";
        },
      };
    }

    case "delay": {
      let until = 0;
      const [minF, maxF] = raw.ms !== undefined ? ["ms", "ms"] : ["minMs", "maxMs"];
      const countdown = countdownOf(raw);
      let own: RingEffect | null = null;
      return {
        ...base,
        enter: (ctx) => {
          until = ctx.now() + randomBetween(ctx.random, ctx.vars.read(v(minF)), ctx.vars.read(v(maxF)));
          own = null;
          if (!countdown.style) return;
          // central only: from the entry. With pods and more than 20 ms: all start 20 ms after the entry and end with the delay
          const { central, pods } = effectTargets(ctx, raw.countdownTarget);
          const start = pods.length > 0 && until - ctx.now() > 20 ? ctx.now() + 20 : ctx.now();
          const total = ctx.vars.read(v("countdownTotalMs"));
          if (central) ctx.effect = own = countdown.effect(ctx.vars, countdown.from, start, until, total);
          if (start > ctx.now()) {
            for (const id of pods) {
              const effect = countdown.effect(ctx.vars, countdown.from, start, until, total);
              if (effect) ctx.network.setEffect(id, effect);
            }
          }
        },
        exit: (ctx) => freezeEffect(ctx, own),
        execute: (ctx) => (ctx.now() >= until ? "next" : "running"),
        deadline: () => until,
      };
    }

    case "button": {
      let enterTime = 0;
      let countAtEnter = 0;
      let pressed = false;
      let timeout = 0;
      const random = raw.timeoutMs === undefined && raw.minTimeoutMs !== undefined;
      const record = str(raw.record);
      const storeAs = str(raw.storeAs);
      const pressedConnected = targets.pressed !== undefined;
      const countdown = countdownOf(raw);
      let own: RingEffect | null = null;
      return {
        ...base,
        enter: (ctx) => {
          own = null;
          enterTime = ctx.now();
          countAtEnter = ctx.button.pressCount;
          pressed = false;
          timeout = 0;
          if (raw.timeoutMs !== undefined) timeout = ctx.vars.read(v("timeoutMs"));
          else if (random) timeout = randomBetween(ctx.random, ctx.vars.read(v("minTimeoutMs")), ctx.vars.read(v("maxTimeoutMs")));
          if (countdown.style && timeout > 0) {
            ctx.effect = own = countdown.effect(ctx.vars, countdown.from, enterTime, enterTime + timeout, ctx.vars.read(v("countdownTotalMs")));
          }
        },
        exit: (ctx) => freezeEffect(ctx, own),
        execute: (ctx) => {
          if (!pressed) {
            if (ctx.button.pressCount === countAtEnter) {
              if (timeout > 0 && ctx.now() - enterTime >= timeout) return "timeout";
              return "running";
            }
            pressed = true;
            freezeEffect(ctx, own); // a press stops the countdown, the ring keeps the last frame
            const reaction = ctx.button.lastPressTime - enterTime;
            if (record) ctx.results.record(ctx.now(), record, ctx.centralPodId, reaction);
            if (record) ctx.log("result", `RESULT,${ctx.now()},${record},${ctx.centralPodId},${reaction}`);
            if (storeAs) ctx.vars.set(storeAs, reaction);
            if (pressedConnected) return "pressed";
          }
          if (ctx.button.down) return "running";
          const shortMs = raw.shortMs === undefined ? 1000 : ctx.vars.read(v("shortMs"));
          return ctx.button.lastHeldMs < shortMs ? "short" : "long";
        },
        deadline: () => (!pressed && timeout > 0 ? enterTime + timeout : undefined),
        forceTimeout: () => (pressed ? "running" : "timeout"),
      };
    }

    case "if": {
      const op = typeof raw.op === "string" ? raw.op : "==";
      return {
        ...base,
        enter: () => undefined,
        execute: (ctx) => {
          const l = ctx.vars.read(v("left"));
          const r = ctx.vars.read(v("right"));
          const result =
            op === "==" || op === "=" ? l === r : op === "!=" || op === "!" ? l !== r : op === ">" ? l > r : op === "<" ? l < r : op === ">=" ? l >= r : l <= r;
          return result ? "true" : "false";
        },
      };
    }

    case "setVariable": {
      const op = typeof raw.op === "string" ? raw.op : "=";
      const name = String(raw.var);
      return {
        ...base,
        enter: () => undefined,
        execute: (ctx) => {
          const current = ctx.vars.get(name);
          const value = ctx.vars.read(v("value"));
          if (op === "=" || op === "set") ctx.vars.set(name, value);
          else if (op === "+" || op === "add") ctx.vars.set(name, current + value);
          else if (op === "-" || op === "sub") ctx.vars.set(name, current - value);
          else if (op === "random" || op === "?") ctx.vars.set(name, ctx.random.below(value));
          else {
            // randomOther: never the current value, if there is another one
            let result = ctx.random.below(value);
            if (value >= 2 && current >= 0 && current < value) {
              result = ctx.random.below(value - 1);
              if (result >= current) result++;
            }
            ctx.vars.set(name, result);
          }
          return "next";
        },
      };
    }

    case "remotePress": {
      const avoid = raw.mode === "avoid";
      const colorActive = remoteColor(raw.color, avoid ? colorToRgb("red") : colorToRgb("green"));
      const colorAfter = remoteColor(raw.colorAfter, OFF);
      const record = str(raw.record);
      const storeAs = str(raw.storeAs);
      let enterTime = 0;
      let podId = 0;
      let cmdSeq = 0;
      let armed = false;
      const countdown = countdownOf(raw);
      // a countdown needs a fixed length: the timeout is read once on enter, else on every pass (programs.md §7.2)
      let fixedTimeout = 0;
      const timeoutAt = (ctx: Ctx) =>
        raw.timeoutMs === undefined ? undefined : enterTime + (countdown.style ? fixedTimeout : ctx.vars.read(v("timeoutMs")));
      return {
        ...base,
        enter: (ctx) => {
          enterTime = ctx.now();
          podId = ctx.vars.read(v("pod")) & 0xff; // uint8_t on the pod
          armed = false;
          fixedTimeout = raw.timeoutMs === undefined ? 0 : ctx.vars.read(v("timeoutMs"));
          if (podId >= ctx.network.podCount) {
            ctx.log("info", `${raw.name}: pod ${podId} not available`);
            return;
          }
          // the ARM command carries the countdown, which the pod plays from its activation over the timeout
          // (countdownTotalMs: part-way, the ARM carries the elapsed part)
          const total = ctx.vars.read(v("countdownTotalMs"));
          cmdSeq = ctx.network.arm(
            podId,
            { mode: avoid ? "avoid" : "hit", colorActive, colorAfter, countdown: (litAt) => countdown.effect(ctx.vars, colorActive, litAt, litAt + fixedTimeout, total) },
            ctx.now(),
          );
          armed = true;
        },
        execute: (ctx) => {
          if (!armed) return "timeout";
          for (let event = ctx.network.poll(); event; event = ctx.network.poll()) {
            if (event.podId !== podId || event.cmdSeq !== cmdSeq) continue; // an earlier activation
            ctx.network.reset(podId);
            if (record) {
              ctx.results.record(ctx.now(), record, podId, event.reactionMs);
              ctx.log("result", `RESULT,${ctx.now()},${record},${podId},${event.reactionMs}`);
            }
            if (storeAs) ctx.vars.set(storeAs, event.reactionMs);
            return "next";
          }
          const at = timeoutAt(ctx);
          if (at !== undefined && ctx.now() >= at) {
            ctx.network.reset(podId);
            return "timeout";
          }
          return "running";
        },
        deadline: (ctx) => (armed ? timeoutAt(ctx) : undefined),
        forceTimeout: (ctx) => {
          if (armed) ctx.network.reset(podId);
          return "timeout";
        },
      };
    }

    case "remoteMultiPress": {
      const includeCentral = raw.includeCentral !== false;
      const hitColor = remoteColor(raw.hitColor, colorToRgb("green"));
      const avoidColor = remoteColor(raw.avoidColor, colorToRgb("red"));
      const record = str(raw.record);
      let enterTime = 0;
      let podCount = 0;
      let avoidMask = 0;
      let remaining = 0;
      let startAt = 0;
      let centralLit = false;
      let centralLitAt = 0;
      let pressCountAtLight = 0;
      const cmdSeqs: number[] = [];
      const countdown = countdownOf(raw);
      let fixedTimeout = 0;
      const timeoutAt = (ctx: Ctx) =>
        raw.timeoutMs === undefined ? undefined : enterTime + (countdown.style ? fixedTimeout : ctx.vars.read(v("timeoutMs")));
      return {
        ...base,
        enter: (ctx) => {
          enterTime = ctx.now();
          fixedTimeout = raw.timeoutMs === undefined ? 0 : ctx.vars.read(v("timeoutMs"));
          avoidMask = 0;
          remaining = 0;
          centralLit = false;
          const connected = ctx.network.podCount;
          const wanted = raw.pods === undefined ? connected : ctx.vars.read(v("pods"));
          podCount = Math.min(Math.max(wanted, 0), Math.min(connected, MAX_MULTI_PODS));
          const total = podCount + (includeCentral ? 1 : 0);
          if (total === 0) return;
          const avoidCount = Math.min(Math.max(ctx.vars.read(v("avoid")), 0), total - 1);
          for (let picked = 0; picked < avoidCount; ) {
            const bit = 1 << ctx.random.below(total);
            if ((avoidMask & bit) === 0) {
              avoidMask |= bit;
              picked++;
            }
          }
          const lead = raw.syncStartMs === undefined ? 20 : ctx.vars.read(v("syncStartMs"));
          startAt = ctx.now() + lead;
          const limit = timeoutAt(ctx) ?? 0;
          // every lit pod and the central count down together from the sync start to the timeout (D = T - syncStartMs)
          for (let i = 0; i < podCount; i++) {
            const isAvoid = (avoidMask & (1 << i)) !== 0;
            const colorActive = isAvoid ? avoidColor : hitColor;
            cmdSeqs[i] = ctx.network.arm(
              i,
              {
                mode: isAvoid ? "avoid" : "hit",
                colorActive,
                startAt: lead > 0 ? startAt : undefined,
                countdown: (litAt) => countdown.effect(ctx.vars, colorActive, litAt, limit),
              },
              ctx.now(),
            );
            if (!isAvoid) remaining |= 1 << i;
          }
          if (includeCentral && (avoidMask & (1 << podCount)) === 0) remaining |= 1 << podCount;
        },
        execute: (ctx) => {
          const centralBit = 1 << podCount;
          if (includeCentral && !centralLit && ctx.now() >= startAt) {
            const color = avoidMask & centralBit ? avoidColor : hitColor;
            ctx.leds.fill(color);
            ctx.effect = countdown.effect(ctx.vars, color, startAt, timeoutAt(ctx) ?? 0);
            centralLit = true;
            centralLitAt = ctx.now();
            pressCountAtLight = ctx.button.pressCount;
          }
          for (let event = ctx.network.poll(); event; event = ctx.network.poll()) {
            if (event.podId >= podCount || event.cmdSeq !== cmdSeqs[event.podId]) continue;
            const bit = 1 << event.podId;
            if (event.avoidHit || avoidMask & bit) {
              ctx.network.reset(event.podId);
              return "avoidHit";
            }
            if (remaining & bit) {
              remaining &= ~bit;
              ctx.network.reset(event.podId);
              if (record) {
                ctx.results.record(ctx.now(), record, event.podId, event.reactionMs);
                ctx.log("result", `RESULT,${ctx.now()},${record},${event.podId},${event.reactionMs}`);
              }
            }
          }
          if (centralLit && ctx.button.pressCount !== pressCountAtLight) {
            pressCountAtLight = ctx.button.pressCount;
            if (avoidMask & centralBit) return "avoidHit";
            if (remaining & centralBit) {
              remaining &= ~centralBit;
              ctx.leds.fill(OFF);
              ctx.effect = null;
              if (record) {
                const reaction = ctx.button.lastPressTime - centralLitAt;
                ctx.results.record(ctx.now(), record, ctx.centralPodId, reaction);
                ctx.log("result", `RESULT,${ctx.now()},${record},${ctx.centralPodId},${reaction}`);
              }
            }
          }
          if (remaining === 0) return "next";
          const at = timeoutAt(ctx);
          if (at !== undefined && ctx.now() >= at) return "timeout";
          return "running";
        },
        deadline: timeoutAt,
        forceTimeout: () => "timeout",
        pendingLight: () => (includeCentral && !centralLit ? startAt : undefined),
      };
    }

    case "toggle": {
      // programs.md §7.15, ToggleBlock.cpp: pods flip between two team colours on every press
      const includeCentral = raw.includeCentral !== false;
      const teamColors: [Rgb, Rgb] =
        Array.isArray(raw.colors) && raw.colors.length === 2
          ? [remoteColor(raw.colors[0], colorToRgb("red")), remoteColor(raw.colors[1], colorToRgb("blue"))]
          : [colorToRgb("red"), colorToRgb("blue")];
      const startMode = typeof raw.start === "string" ? raw.start : "alternate";
      const countdown = countdownOf(raw);
      const stores = [str(raw.storeA), str(raw.storeB), str(raw.storeTimeA), str(raw.storeTimeB), str(raw.storeFlips)];
      let podCount = 0;
      let startAt = 0;
      let endAt = 0;
      let cooldown = 0;
      let centralLit = false;
      let pressCountAtLight = 0;
      let centralLastFlip = 0;
      let waiting: ((color: Rgb) => RingEffect | null) | null = null;
      // per index (peripherals 0 … podCount−1, the central last): owner, accepted flips, time of the last owner change
      let participants: boolean[] = [];
      let owner: number[] = [];
      let flips: number[] = [];
      let changedAt: number[] = [];
      let teamMs: [number, number] = [0, 0];
      const cmdSeqs: number[] = [];
      const colorOf = (o: number): Rgb => (o === OWNER_NONE ? OFF : teamColors[o]!);
      const showCentral = (ctx: Ctx) => {
        const color = colorOf(owner[podCount]!);
        ctx.leds.fill(color);
        ctx.effect = waiting?.(color) ?? null; // same start time as the pods: a flip joins the animation
      };
      // the owner of an index changes at `at`: the time up to then goes to the old owner
      const flip = (index: number, newOwner: number, at: number) => {
        at = Math.max(at, changedAt[index]!);
        if (owner[index] !== OWNER_NONE) teamMs[owner[index]! as 0 | 1] += at - changedAt[index]!;
        changedAt[index] = at;
        owner[index] = newOwner;
      };
      const allSame = (o: number) => participants.some(Boolean) && participants.every((p, i) => !p || owner[i] === o);
      const finish = (ctx: Ctx, at: number, port: string): PortResult => {
        const teamPods = [0, 0];
        let totalFlips = 0;
        for (let i = 0; i <= podCount; i++) {
          if (!participants[i]) continue;
          flip(i, owner[i]!, at); // adds the time up to `at` to the owner
          totalFlips += flips[i]!;
          if (owner[i] !== OWNER_NONE) teamPods[owner[i]!]!++;
          // the ring keeps the colour, a press no longer changes it (plain activation, same colour before and after)
          const color = colorOf(owner[i]!);
          if (i === podCount) {
            ctx.leds.fill(color);
            ctx.effect = null;
          } else {
            ctx.network.arm(i, { mode: "hit", colorActive: color, colorAfter: color }, ctx.now());
          }
        }
        const values = [teamPods[0]!, teamPods[1]!, teamMs[0], teamMs[1], totalFlips];
        stores.forEach((name, i) => name !== undefined && ctx.vars.set(name, values[i]!));
        return port;
      };
      return {
        ...base,
        enter: (ctx) => {
          centralLit = false;
          ctx.effect = null;
          teamMs = [0, 0];
          participants = [];
          owner = [];
          flips = [];
          changedAt = [];
          waiting = null;
          const connected = ctx.network.podCount;
          const wanted = raw.pods === undefined ? connected : ctx.vars.read(v("pods"));
          podCount = Math.min(Math.max(wanted, 0), Math.min(connected, MAX_MULTI_PODS));
          const fixed = raw.durationMs !== undefined;
          const duration = randomBetween(ctx.random, ctx.vars.read(v(fixed ? "durationMs" : "minDurationMs")), ctx.vars.read(v(fixed ? "durationMs" : "maxDurationMs")));
          cooldown = Math.min(Math.max(raw.cooldownMs === undefined ? 300 : ctx.vars.read(v("cooldownMs")), 0), 65535);
          const lead = Math.max(raw.syncStartMs === undefined ? 20 : ctx.vars.read(v("syncStartMs")), 0);
          startAt = ctx.now() + lead;
          endAt = startAt + Math.max(duration, 0);
          if (countdown.style && duration > 0) waiting = (lit) => countdown.effect(ctx.vars, lit, startAt, endAt);
          let ordinal = 0;
          for (let i = 0; i <= podCount; i++) {
            const central = i === podCount;
            if (central && !includeCentral) continue;
            let startOwner = OWNER_NONE;
            switch (startMode) {
              case "a":
                startOwner = OWNER_A;
                break;
              case "b":
                startOwner = OWNER_B;
                break;
              case "alternate":
                startOwner = ordinal & 1 ? OWNER_B : OWNER_A;
                break;
              case "random":
                startOwner = ctx.random.below(2) === 0 ? OWNER_A : OWNER_B;
                break;
            }
            owner[i] = startOwner;
            flips[i] = 0;
            changedAt[i] = startAt;
            participants[i] = true;
            ordinal++;
            if (central) continue;
            cmdSeqs[i] = ctx.network.arm(
              i,
              {
                mode: "hit",
                colorActive: teamColors[0],
                colorAfter: teamColors[1],
                startAt: lead > 0 ? startAt : undefined,
                toggle: { startOwner, cooldownMs: cooldown, waiting },
              },
              ctx.now(),
            );
          }
        },
        execute: (ctx) => {
          const centralIndex = podCount;
          let flipped = false;
          if (participants[centralIndex] && !centralLit && ctx.now() >= startAt) {
            showCentral(ctx);
            centralLit = true;
            pressCountAtLight = ctx.button.pressCount;
          }
          for (let event = ctx.network.poll(); event; event = ctx.network.poll()) {
            const t = event.toggle;
            if (!t || event.podId >= podCount || t.flipCount === 0 || !participants[event.podId]) continue;
            if (event.cmdSeq !== cmdSeqs[event.podId] || t.owner > OWNER_B || t.at > endAt) continue; // not part of this game
            if (t.flipCount - flips[event.podId]! <= 0) continue; // duplicate or older frame
            flips[event.podId] = t.flipCount;
            if (owner[event.podId] !== t.owner) {
              flip(event.podId, t.owner, t.at);
              flipped = true;
            }
          }
          if (centralLit && ctx.button.pressCount !== pressCountAtLight) {
            pressCountAtLight = ctx.button.pressCount; // several presses in one pass count once
            const pressAt = ctx.button.lastPressTime;
            if ((flips[centralIndex] === 0 || pressAt - centralLastFlip >= cooldown) && pressAt <= endAt) {
              centralLastFlip = pressAt;
              flips[centralIndex]!++;
              flip(centralIndex, owner[centralIndex] === OWNER_A ? OWNER_B : OWNER_A, pressAt);
              showCentral(ctx);
              flipped = true;
            }
          }
          if (flipped) {
            // allA / allB are only checked after a flip, and only when connected (no fallback to next)
            if (base.targets.allA !== undefined && allSame(OWNER_A)) return finish(ctx, ctx.now(), "allA");
            if (base.targets.allB !== undefined && allSame(OWNER_B)) return finish(ctx, ctx.now(), "allB");
          }
          if (ctx.now() >= endAt) return finish(ctx, endAt, "next");
          return "running";
        },
        deadline: () => endAt,
        pendingLight: () => (participants[podCount] && !centralLit ? startAt : undefined),
        centralToggle: () => (participants[podCount] && centralLit ? { owner: owner[podCount]!, flips: flips[podCount]! } : null),
      };
    }

    case "remoteResetAll": {
      const ledsOff = raw.ledsOff !== false;
      return {
        ...base,
        enter: () => undefined,
        execute: (ctx) => {
          const connected = ctx.network.podCount;
          const count = raw.pods === undefined ? connected : Math.min(Math.max(ctx.vars.read(v("pods")), 0), connected);
          for (let i = 0; i < count; i++) ctx.network.reset(i);
          if (ledsOff) {
            ctx.leds.fill(OFF);
            ctx.effect = null;
          }
          return "next";
        },
      };
    }

    case "summary": {
      // programs.md §7.7 (programFormat 6): `show` puts the average on the central's ring as a bar and waits showMs;
      // without values there is no bar and no wait. A pause during the bar keeps it (Block::resume).
      const metric = String(raw.metric);
      const reset = raw.reset !== false;
      const show = raw.show === true;
      let started = false;
      let until: number | undefined;      // end of the bar while it shows
      return {
        ...base,
        enter: (ctx) => {
          if (ctx.resuming && started && until !== undefined) return;
          started = false;
          until = undefined;
        },
        execute: (ctx) => {
          if (!started) {
            started = true;
            const s = ctx.results.stats(metric);
            ctx.log("summary", `SUMMARY,${metric},${s.count},${s.average},${s.best},${s.worst}`);
            const store = (field: string, value: number) => {
              const name = str(raw[field]);
              if (name) ctx.vars.set(name, value);
            };
            store("storeAverage", s.average);
            store("storeBest", s.best);
            store("storeWorst", s.worst);
            store("storeCount", s.count);
            if (show && s.count > 0) {
              const { percent, band } = summaryBar(s.average, ctx.vars.read(v("targetMs")));
              ctx.effect = { kind: "level", color: colorToRgb(band), color2: OFF, startAt: ctx.now(), periodMs: 500, brightness: 255, percent };
              const showMs = Math.min(60000, Math.max(0, raw.showMs === undefined ? 3000 : ctx.vars.read(v("showMs"))));
              // showMs 0: the bar stays on the ring until the next LED change, the block does not wait
              if (showMs > 0) until = ctx.now() + showMs;
            }
            if (reset) ctx.results.reset(metric);
          }
          if (until === undefined) return "next";
          if (ctx.now() < until) return "running";
          until = undefined;
          ctx.leds.fill(OFF);     // the firmware switches the ring off (turnOff) when the bar ends
          ctx.effect = null;
          return "next";
        },
        deadline: () => until,
      };
    }

    case "effect": {
      // programs.md §7: starts the effect on enter; wait:false continues at once, wait:true at start + syncStartMs + durationMs
      const kind = (EFFECTS as readonly string[]).includes(raw.effect as string) ? (raw.effect as EffectKind) : "solid";
      const leds = Array.isArray(raw.leds) ? raw.leds.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < LED_COUNT) : undefined;
      const wait = raw.wait === true;
      let finishAt = 0;
      return {
        ...base,
        enter: (ctx) => {
          const sync = raw.syncStartMs === undefined ? 20 : Math.max(0, ctx.vars.read(v("syncStartMs")));
          const startAt = ctx.now() + sync;
          const duration = Math.max(0, ctx.vars.read(v("durationMs")));
          finishAt = startAt + duration;
          const effect: RingEffect = {
            kind,
            color: raw.color === undefined ? WHITE : colorToRgb(raw.color),
            color2: raw.color2 === undefined ? OFF : colorToRgb(raw.color2),
            startAt,
            endAt: duration > 0 ? startAt + duration : undefined,
            periodMs: ctx.vars.read(v("periodMs")) > 0 ? Math.min(65535, ctx.vars.read(v("periodMs"))) : 500,
            brightness: raw.brightness === undefined ? 255 : Math.min(255, Math.max(0, ctx.vars.read(v("brightness")))),
            // trafficLight switch points (format 7, #157)
            ...(kind === "trafficLight" && (raw.yellowAtMs !== undefined || raw.redAtMs !== undefined)
              ? {
                  trafficAt: {
                    yellow: raw.yellowAtMs === undefined ? undefined : ctx.vars.read(v("yellowAtMs")),
                    red: raw.redAtMs === undefined ? undefined : ctx.vars.read(v("redAtMs")),
                  },
                }
              : {}),
          };
          const { central, pods } = effectTargets(ctx, raw.target);
          if (central) ctx.effect = { ...effect, leds };
          for (const id of pods) ctx.network.setEffect(id, effect);
        },
        execute: (ctx) => (wait && ctx.now() < finishAt ? "running" : "next"),
        deadline: () => (wait ? finishAt : undefined),
      };
    }

    case "charge": {
      // programs.md 7.13 (ChargeBlock.cpp, HoldSession.cpp)
      const accumulate = raw.mode === "accumulate";
      const style = typeof raw.style === "string" ? raw.style : "fill";
      const color = remoteColor(raw.color, colorToRgb("green"));
      const color2 = remoteColor(raw.color2, colorToRgb("red"));
      const record = str(raw.record);
      const storeAs = str(raw.storeAs);
      const storePercent = str(raw.storePercent);
      const randomTimeout = raw.timeoutMs === undefined && raw.minTimeoutMs !== undefined;
      const countdown = countdownOf(raw);
      let target: HoldTarget | null = null;
      let watch: HoldWatch | null = null;
      let enterTime = 0;
      let onset = 0;
      let max = 1;
      let decay = 0;
      let limit = 0;
      let everHeld = false;
      let active = false;
      let p = 0;
      let c0 = 0;
      let r = 0;
      let cRelease = 0;
      let idle: RingEffect | null = null;

      const decayed = (t: number) => (decay > 0 ? Math.max(0, cRelease - ((t - r) * max) / decay) : cRelease);
      const chargeAt = (t: number) => (active ? Math.min(max, c0 + Math.max(0, t - p - onset)) : everHeld ? decayed(t) : 0);
      const store = (ctx: Ctx, charge: number) => {
        const ms = Math.round(charge);
        if (storeAs) ctx.vars.set(storeAs, ms);
        if (storePercent) ctx.vars.set(storePercent, Math.trunc((ms * 100 + Math.trunc(max / 2)) / max));
        if (record) {
          ctx.results.record(ctx.now(), record, target!.podId, ms);
          ctx.log("result", `RESULT,${ctx.now()},${record},${target!.podId},${ms}`);
        }
      };
      const dark = Array.from({ length: LED_COUNT }, () => OFF);
      const ring = (t: number): Rgb[] => {
        if (!everHeld) return idle ? renderRing(dark, idle, t) : chargeRing(style, 0, color, color2);
        return chargeRing(style, chargeAt(t) / max, color, color2);
      };
      const finish = (ctx: Ctx, port: string, charge: number) => {
        store(ctx, charge);
        resetRing(ctx, target!);
        return port;
      };
      const timeout = (ctx: Ctx) => {
        if (accumulate) store(ctx, chargeAt(enterTime + limit)); // the charge when the time ran out
        resetRing(ctx, target!);
        return "timeout";
      };
      const fullPort = (ctx: Ctx, fullAt: number) => {
        const flash = fullColor(style, color, color2);
        store(ctx, max);
        showRing(ctx, target!, frameEffect((t) => fullFlashRing(flash, t - fullAt), fullAt));
        return "full";
      };
      return {
        ...base,
        enter: (ctx) => {
          enterTime = ctx.now();
          onset = Math.max(0, ctx.vars.read(v("onsetMs")));
          max = Math.max(1, ctx.vars.read(v("maxMs")));
          decay = accumulate ? Math.max(0, ctx.vars.read(v("decayMs"))) : 0;
          limit = 0;
          if (raw.timeoutMs !== undefined) limit = ctx.vars.read(v("timeoutMs"));
          else if (randomTimeout) limit = randomBetween(ctx.random, ctx.vars.read(v("minTimeoutMs")), ctx.vars.read(v("maxTimeoutMs")));
          limit = Math.max(0, limit);
          everHeld = false;
          active = false;
          c0 = cRelease = 0;
          target = holdTarget(ctx, raw.pod);
          watch = null;
          if (!target) {
            ctx.log("info", `${raw.name}: pod not available`);
            return;
          }
          watch = new HoldWatch(target.button);
          watch.enter(enterTime, false);
          idle = limit > 0 ? countdown.effect(ctx.vars, color, enterTime, enterTime + limit) : null;
          showRing(ctx, target, frameEffect(ring));
        },
        execute: (ctx) => {
          if (!target || !watch) return "timeout";
          const now = ctx.now();
          for (let again = true; again; ) {
            again = false;
            if (!active && watch.poll()) {
              c0 = accumulate && everHeld ? decayed(watch.at) : 0;
              p = watch.at;
              active = everHeld = true;
            }
            if (!active) break;
            const fullAt = p + onset + (max - c0);
            const rel = watch.released();
            if (rel === undefined) {
              if (now >= fullAt) return fullPort(ctx, fullAt);
            } else if (rel >= fullAt) {
              return fullPort(ctx, fullAt);
            } else if (!accumulate) {
              if (rel - p < onset) return finish(ctx, targets.early !== undefined ? "early" : "released", 0);
              return finish(ctx, "released", Math.min(max, rel - p - onset));
            } else {
              // a release pauses the charge, or drains it
              cRelease = Math.min(max, c0 + Math.max(0, rel - p - onset));
              r = rel;
              active = false;
              watch.rearm();
              again = true;
            }
          }
          if (limit > 0 && now - enterTime >= limit) return timeout(ctx);
          return "running";
        },
        deadline: () => (target && limit > 0 ? enterTime + limit : undefined),
        forceTimeout: (ctx) => (target ? timeout(ctx) : "timeout"),
      };
    }

    case "release": {
      // programs.md 7.14 (ReleaseBlock.cpp, HoldSession.cpp)
      const signal = raw.mode === "signal";
      const holdColor = remoteColor(raw.holdColor, colorToRgb("yellow"));
      const heldColor = remoteColor(raw.heldColor, holdColor);
      const goColor = remoteColor(raw.goColor, colorToRgb("green"));
      const allowHeld = typeof raw.allowHeld === "boolean" ? raw.allowHeld : !signal;
      const record = str(raw.record);
      const storeAs = str(raw.storeAs);
      const countdown = countdownOf(raw);
      let target: HoldTarget | null = null;
      let watch: HoldWatch | null = null;
      let enterTime = 0;
      let holdTimeout = 0;
      let maxHold = 0;
      let goDelay = 0;
      let timeoutMs = 0;
      let cd: RingEffect | null = null;
      const positive = (ctx: Ctx, field: string) => (raw[field] === undefined ? 0 : Math.max(0, ctx.vars.read(v(field))));
      const switchAt = () => watch!.at + goDelay;
      const dark = Array.from({ length: LED_COUNT }, () => OFF);
      const colors = { hold: holdColor, held: heldColor, go: goColor };
      const ring = (t: number): Rgb[] => {
        if (!watch!.started) return releaseRing("waiting", colors);
        if (signal) return t >= switchAt() ? (cd ? renderRing(dark, cd, t) : releaseRing("go", colors)) : releaseRing("held", colors);
        return cd ? renderRing(dark, cd, t) : releaseRing("held", colors);
      };
      const startRing = (ctx: Ctx) => {
        // the countdown starts with the hold (trigger) or with the switch (signal)
        if (signal) cd = timeoutMs > 0 ? countdown.effect(ctx.vars, goColor, switchAt(), switchAt() + timeoutMs) : null;
        else cd = maxHold > 0 ? countdown.effect(ctx.vars, heldColor, watch!.at, watch!.at + maxHold) : null;
      };
      const leaveWith = (ctx: Ctx, port: string) => {
        resetRing(ctx, target!);
        return port;
      };
      const timeoutAt = () => {
        if (!watch) return undefined;
        if (!watch.started) return holdTimeout > 0 ? enterTime + holdTimeout : undefined;
        if (signal) return timeoutMs > 0 ? switchAt() + timeoutMs : undefined;
        return maxHold > 0 ? watch.at + maxHold : undefined;
      };
      return {
        ...base,
        enter: (ctx) => {
          enterTime = ctx.now();
          holdTimeout = positive(ctx, "holdTimeoutMs");
          maxHold = signal ? 0 : positive(ctx, "maxHoldMs");
          timeoutMs = signal ? positive(ctx, "timeoutMs") : 0;
          goDelay = 0;
          if (signal) {
            const [minF, maxF] = raw.goMs !== undefined ? ["goMs", "goMs"] : ["minGoMs", "maxGoMs"];
            goDelay = randomBetween(ctx.random, positive(ctx, minF), positive(ctx, maxF));
          }
          cd = null;
          target = holdTarget(ctx, raw.pod);
          watch = null;
          if (!target) {
            ctx.log("info", `${raw.name}: pod not available`);
            return;
          }
          watch = new HoldWatch(target.button);
          watch.enter(enterTime, allowHeld);
          if (watch.started) startRing(ctx);
          showRing(ctx, target, frameEffect(ring));
        },
        execute: (ctx) => {
          if (!target || !watch) return "timeout";
          const now = ctx.now();
          if (!watch.started && watch.poll()) startRing(ctx);
          if (watch.started) {
            const rel = watch.released();
            if (rel !== undefined) {
              if (!signal) {
                if (storeAs) ctx.vars.set(storeAs, rel - watch.at);
                return leaveWith(ctx, "next");
              }
              if (rel < switchAt()) return leaveWith(ctx, "falseStart");
              const reaction = rel - switchAt();
              if (record) {
                ctx.results.record(now, record, target.podId, reaction);
                ctx.log("result", `RESULT,${now},${record},${target.podId},${reaction}`);
              }
              if (storeAs) ctx.vars.set(storeAs, reaction);
              return leaveWith(ctx, "next");
            }
          }
          const at = timeoutAt();
          if (at !== undefined && now >= at) return leaveWith(ctx, watch.started ? "timeout" : "noHold");
          return "running";
        },
        deadline: timeoutAt,
        forceTimeout: (ctx) => (target ? leaveWith(ctx, watch!.started ? "timeout" : "noHold") : "timeout"),
      };
    }

    case "communicate": {
      // programs.md §7.16: enter builds the report and keeps it in the buffer, then waits for a client
      // command, a press of the central's button or the timeout (in that order)
      const metrics = nameList(raw.metrics);
      const varNames = nameList(raw.vars);
      const editable = editableOf(raw.editable);
      const color = colorToRgb(raw.color ?? "cyan");
      const portOf: Record<Command, string> = { continue: "next", repeat: "repeat", stop: "stop" };
      /** the report of this entry while the block waits; null when it is not waiting */
      let report: Report | null = null;
      let answer: string | null = null;
      let countAtEnter = 0;
      let enterTime = 0;
      let timeout = 0;
      return {
        ...base,
        programStart: () => {
          report = null;
          answer = null;
        },
        enter: (ctx) => {
          // a resumed block (restartCurrentBlock) keeps its report, its press baseline and builds no second one
          if (!ctx.resuming) {
            countAtEnter = ctx.button.pressCount;
            const period = ctx.results.takePeriod(metrics);
            const vars = Object.fromEntries(varNames.map((name) => [name, ctx.vars.get(name)]));
            report = ctx.reports.build(ctx.now(), period, vars);
            ctx.log("info", `REPORT,${report.id},${report.cycle}`);
          }
          answer = null;
          enterTime = ctx.now();
          timeout = raw.timeoutMs === undefined ? 0 : Math.max(0, ctx.vars.read(v("timeoutMs")));
          ctx.leds.fill(color);
          ctx.effect = null;
        },
        exit: () => {
          report = null;
          answer = null;
        },
        execute: (ctx) => {
          if (answer !== null) return answer;
          if (ctx.button.pressCount !== countAtEnter) return "pressed";
          if (timeout > 0 && ctx.now() - enterTime >= timeout) return "timeout";
          return "running";
        },
        deadline: () => (report !== null && timeout > 0 ? enterTime + timeout : undefined),
        command: (name) => {
          if (report === null) return false;
          answer = portOf[name];
          return true;
        },
        view: (ctx) =>
          report === null
            ? null
            : {
                block: base.name,
                report,
                editable: Object.fromEntries(Object.entries(editable).map(([name, range]) => [name, { ...range, value: ctx.vars.get(name) }])),
              },
      };
    }

    case "repeat": {
      // RepeatBlock.cpp, programs.md §7.10: counted on execute (once per entry), not on enter
      let counter = 0;
      const storeIndex = str(raw.storeIndex);
      return {
        ...base,
        programStart: () => {
          counter = 0;
        },
        enter: () => undefined,
        execute: (ctx) => {
          counter++;
          if (counter <= ctx.vars.read(v("count"))) {
            if (storeIndex) ctx.vars.set(storeIndex, counter);
            return "body";
          }
          counter = 0;
          return "done";
        },
      };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ simulator */

export type RunOptions = {
  /** pause right after the next block is entered */
  stopOnEnter?: boolean;
  /** pause when one of these blocks is entered */
  breakpoints?: ReadonlySet<string>;
};

/** why `advance` / `step` returned */
export type StopReason = "time" | "paused" | "waiting" | "ended";

export type PodView = {
  id: number;
  central: boolean;
  leds: Rgb[];
  /** a peripheral that is lit and waits for its press */
  state: PeripheralState | "central";
  held: boolean;
  /** toggle block: owner (`OWNER_A`, `OWNER_B`, `OWNER_NONE`) and accepted flips while the game runs */
  toggle?: { owner: number; flips: number };
};

export type Snapshot = {
  time: number;
  running: boolean;
  current: string | null;
  /** blocks entered so far (for the "edge just taken") */
  previous: string | null;
  variables: Record<string, number>;
  pods: PodView[];
  metrics: { metric: string; count: number; average: number; best: number; worst: number }[];
  measurements: Measurement[];
  log: LogEntry[];
  steps: number;
  /** like `status.timers` (config-api.md §5): `timerStop`s without a running timer since the start */
  timers: { orphanStops: number };
  /** the communicate block that waits for the client (like `status.waiting`), else null */
  waiting: CommunicateView | null;
};

export type SimulatorOptions = {
  seed?: number;
  logLimit?: number;
  /** the program's path, the set id and the athlete of the reports (programs.md §7.16) */
  program?: string;
  setId?: string;
  athlete?: string;
};

export class Simulator {
  readonly peripherals: number;
  readonly centralId: number;
  private readonly blocks = new Map<string, SimBlock>();
  private readonly startName: string | null;
  private readonly initialVariables: Record<string, number>;
  private readonly logLimit: number;

  private ctx!: Ctx;
  private time = 0;
  private running = false;
  private current: string | null = null;
  private previous: string | null = null;
  private stepsInPass = 0;
  private midPass = false;
  private entered = 0;
  private logEntries: LogEntry[] = [];
  private version = 0;
  /** running timers: name → start time (programs.md §7.9) */
  private readonly timers = new Map<string, number>();
  private orphanStops = 0;
  /** the report buffer lives as long as the simulator: a program start does not clear it */
  private readonly reports: Reports;
  /** PAUSED (programs.md §7.16): nothing runs and a communicate block does not wait until restartCurrentBlock */
  private paused = false;

  constructor(program: ResolvedProgram, options: SimulatorOptions = {}) {
    const doc = program.doc ?? {};
    this.peripherals = typeof doc.peripherals === "number" && Number.isInteger(doc.peripherals) ? Math.max(0, doc.peripherals) : 0;
    this.centralId = this.peripherals;
    this.logLimit = options.logLimit ?? 500;
    this.reports = new Reports(options.program ?? "", options.setId ?? "", options.athlete ?? "");
    for (const { block } of program.blocks) {
      if (!isObject(block)) continue;
      const sim = createBlock(block);
      if (sim && !this.blocks.has(sim.name)) this.blocks.set(sim.name, sim);
    }
    const first = program.blocks.find((b) => isObject(b.block) && typeof b.block.name === "string");
    this.startName = typeof doc.start === "string" ? doc.start : first ? String(first.block.name) : null;

    // includes first, then the program (resolved.variables); `peripherals` sets two built-ins
    const own = isObject(doc.variables) ? doc.variables : {};
    const vars: Record<string, number> = { ...program.variables };
    if (doc.peripherals !== undefined) {
      if (!("REQUIRED_PERIPHERALS" in own)) vars.REQUIRED_PERIPHERALS = this.peripherals;
      if (!("NODE_COUNT" in own)) vars.NODE_COUNT = this.peripherals + 1;
    }
    this.initialVariables = vars;
    this.reset(options.seed ?? 1);
  }

  /** Back to the start: variables, LEDs, pods, results; the start block is entered at t = 0. */
  reset(seed: number) {
    const vars = new Variables();
    for (const [k, value] of Object.entries(this.initialVariables)) vars.set(k, value);
    this.time = 0;
    this.logEntries = [];
    this.entered = 0;
    this.previous = null;
    this.ctx = {
      now: () => this.time,
      vars,
      button: new Button(),
      leds: Array.from({ length: LED_COUNT }, () => OFF),
      effect: null,
      network: new Network(this.peripherals),
      results: new Results(),
      random: createRandom(seed),
      centralPodId: this.centralId,
      reports: this.reports,
      resuming: false,
      log: (kind, text) => this.log(kind, text),
    };
    this.reports.start();
    this.paused = false;
    this.stepsInPass = 0;
    // BlockManager::start: onProgramStart of every block, all timers stopped, no orphan stops
    for (const block of this.blocks.values()) block.programStart?.();
    this.timers.clear();
    this.orphanStops = 0;
    this.current = this.startName && this.blocks.has(this.startName) ? this.startName : null;
    this.running = this.current !== null;
    if (this.current) this.enter(this.current);
    else this.log("end", "no start block");
    this.midPass = this.running; // the first pass runs at t = 0
    this.version++;
  }

  get changeCount() {
    return this.version;
  }

  get isRunning() {
    return this.running;
  }

  get currentBlock() {
    return this.current;
  }

  /** Press a pod's button (`id` = central for the central). */
  press(id: number) {
    if (id === this.centralId) this.ctx.button.press(this.time);
    else this.ctx.network.press(id, this.time);
    this.version++;
  }

  release(id: number) {
    if (id === this.centralId) this.ctx.button.release(this.time);
    else this.ctx.network.release(id, this.time);
    this.version++;
  }

  /** Runs `ms` of simulated time (one pass per ms), or less if a pause condition is met. */
  advance(ms: number, options: RunOptions = {}): StopReason {
    const target = this.time + Math.max(0, Math.floor(ms));
    while (this.running) {
      if (!this.midPass) {
        if (this.time >= target) return "time";
        this.time++;
        this.ctx.network.tick(this.time);
      }
      if (this.pass(options) === "paused") return "paused";
    }
    return "ended";
  }

  /**
   * Step: runs until the next block is entered, at the current time. A waiting block stays
   * current (returns "waiting") until a press or `skipWait`.
   */
  step(): StopReason {
    if (!this.running) return "ended";
    if (this.pass({ stopOnEnter: true }) === "paused") return "paused";
    if (!this.running) return "ended";
    // pods that light by themselves shortly (syncStartMs) are not a wait for the user
    const block = this.blocks.get(this.current!)!;
    const lights = [this.ctx.network.scheduledUntil, block.pendingLight?.()].filter((t): t is number => t !== undefined && t > this.time);
    if (lights.length) {
      const reason = this.advance(Math.max(...lights) - this.time, { stopOnEnter: true });
      if (reason !== "time") return reason;
    }
    return this.running ? "waiting" : "ended";
  }

  /** The current waiting block's time to end by itself (delay end, timeout), if it has one. */
  deadline(): number | undefined {
    const block = this.current ? this.blocks.get(this.current) : undefined;
    return block?.deadline?.(this.ctx);
  }

  /**
   * Skip wait: jumps to the end of a delay / timeout, or ends the block through its timeout
   * port when it has no deadline. Stops after the next block is entered.
   */
  skipWait(): StopReason {
    if (!this.running || !this.current) return "ended";
    const block = this.blocks.get(this.current)!;
    const at = block.deadline?.(this.ctx);
    if (at !== undefined) {
      while (this.time < at) {
        this.time++;
        this.ctx.network.tick(this.time);
      }
      this.midPass = true;
      return this.advance(0, { stopOnEnter: true });
    }
    if (block.forceTimeout) {
      const port = block.forceTimeout(this.ctx);
      if (port === "running") return "waiting";
      this.leave(block, port);
      this.version++;
      return this.running ? "paused" : "ended";
    }
    return "waiting";
  }

  snapshot(): Snapshot {
    const pods: PodView[] = this.ctx.network.pods.map((p, id) => ({
      id,
      central: false,
      leds: renderRing(Array.from({ length: LED_COUNT }, () => p.color), p.effect, this.time),
      state: p.state,
      held: p.button.down,
      ...(p.toggle ? { toggle: { owner: p.toggle.owner, flips: p.toggle.flips } } : {}),
    }));
    const centralToggle = this.current ? this.blocks.get(this.current)?.centralToggle?.() : null;
    pods.push({
      id: this.centralId,
      central: true,
      leds: renderRing(this.ctx.leds, this.ctx.effect, this.time),
      state: "central",
      held: this.ctx.button.down,
      ...(centralToggle ? { toggle: centralToggle } : {}),
    });
    const results = this.ctx.results;
    const metrics = [...new Set([...results.names(), ...results.all.map((m) => m.metric)])].map((metric) => ({ metric, ...results.stats(metric) }));
    return {
      time: this.time,
      running: this.running,
      current: this.current,
      previous: this.previous,
      variables: Object.fromEntries([...this.ctx.vars.values.entries()].sort(([a], [b]) => a.localeCompare(b))),
      pods,
      metrics,
      measurements: [...results.all],
      log: [...this.logEntries],
      steps: this.entered,
      timers: { orphanStops: this.orphanStops },
      waiting: this.waitingView(),
    };
  }

  /** The waiting communicate block; none while PAUSED (programs.md §7.16). */
  private waitingView(): CommunicateView | null {
    if (this.paused || !this.current) return null;
    return this.blocks.get(this.current)?.view?.(this.ctx) ?? null;
  }

  /** A client `command` (config-api.md §5): answers the waiting communicate block. False if none waits. */
  command(name: Command): boolean {
    if (!this.running || this.paused || !this.current) return false;
    if (!this.blocks.get(this.current)?.command?.(name)) return false;
    this.version++;
    return true;
  }

  /**
   * A client `setVariables`: only while a communicate block waits, only its editable variables, within
   * min … max. All or nothing (config-api.md §5).
   */
  setVariables(values: Record<string, number>): "ok" | SetVariablesError {
    const view = this.waitingView();
    if (!view) return "not_ready";
    const entries = Object.entries(values);
    for (const [name, value] of entries) {
      const range = view.editable[name];
      if (!range) return "not_editable";
      if (!Number.isInteger(value) || value < range.min || value > range.max) return "out_of_range";
    }
    for (const [name, value] of entries) this.ctx.vars.set(name, value);
    this.version++;
    return "ok";
  }

  /** The report buffer: reports not acknowledged yet, oldest first, and how many were dropped. */
  reportBuffer(): { pending: Report[]; dropped: number } {
    return { pending: [...this.reports.pending], dropped: this.reports.dropped };
  }

  /** `ack`: removes a report and the older ones from the buffer (config-api.md §5). */
  ack(reportId: number) {
    this.reports.ack(reportId);
    this.version++;
  }

  /** The pod is PAUSED (a peripheral is lost): nothing runs and a waiting block stops waiting. */
  pause() {
    this.paused = true;
    this.version++;
  }

  /**
   * A pause on the pod (a peripheral was lost, BlockManager::restartCurrentBlock): the current
   * block is entered again, its times and random values are taken anew. The block is not left,
   * so its timers are neither started nor stopped and keep running.
   */
  restartCurrentBlock() {
    if (!this.running || !this.current) return;
    this.paused = false;
    // Block::resume (programs.md §7.16): a communicate block keeps its report, no second one is built
    this.ctx.resuming = true;
    try {
      this.enter(this.current, false);
    } finally {
      this.ctx.resuming = false;
    }
    this.version++;
  }

  /** Text of the log, like the pod's serial output with `trace on` (block events + RESULT / SUMMARY). */
  traceText(): string {
    return this.logEntries.map((e) => (e.kind === "enter" ? `{"event":"block","name":"${e.block}","t":${e.t}}` : e.text)).join("\n");
  }

  /* -------------------------------------------------------------- engine pass */

  private pass(options: RunOptions): "idle" | "paused" {
    if (this.paused) {
      this.endPass(); // PAUSED: no block runs until restartCurrentBlock
      return "idle";
    }
    while (this.running && this.stepsInPass < MAX_STEPS_PER_PASS) {
      const block = this.blocks.get(this.current!)!;
      const port = block.execute(this.ctx);
      if (port === "running") {
        this.endPass();
        return "idle";
      }
      this.stepsInPass++;
      const next = this.leave(block, port);
      if (next && (options.stopOnEnter || options.breakpoints?.has(next))) {
        this.midPass = this.stepsInPass < MAX_STEPS_PER_PASS;
        if (!this.midPass) this.stepsInPass = 0;
        this.version++;
        return "paused";
      }
    }
    this.endPass(); // step limit: the entered block runs in the next pass
    return "idle";
  }

  private endPass() {
    this.stepsInPass = 0;
    this.midPass = false;
    this.version++;
  }

  /** Port selection of BlockManager::run, then exit + enter. Returns the entered block. */
  private leave(block: SimBlock, port: string): string | null {
    let next = block.targets[port];
    if (next === undefined && port !== block.ports[0] && block.ports[0] === "next") next = block.targets.next;
    block.exit?.(this.ctx);
    this.stopTimer(block); // after exit, before the next block's start, also when the program ends here
    if (next === undefined || !this.blocks.has(next)) {
      this.running = false;
      this.midPass = false;
      this.log("end", `program ended in block '${block.name}' (${port})`);
      return null;
    }
    this.previous = block.name;
    this.current = next;
    this.enter(next);
    return next;
  }

  /** BlockManager::stopTimer: records now − start for the central, or counts an orphan stop. */
  private stopTimer(block: SimBlock) {
    const name = block.timerStop;
    if (name === undefined) return;
    const start = this.timers.get(name);
    if (start === undefined) {
      this.orphanStops++;
      this.log("info", `timer '${name}' stopped in '${block.name}' but not running`);
      return;
    }
    this.timers.delete(name);
    const ms = this.time - start;
    this.ctx.results.record(this.time, name, this.centralId, ms);
    this.log("result", `RESULT,${this.time},${name},${this.centralId},${ms}`);
  }

  /** BlockManager::enterCurrent; `applyTimers` = false after a pause (the block was not left). */
  private enter(name: string, applyTimers = true) {
    const block = this.blocks.get(name)!;
    if (applyTimers && block.timerStart !== undefined) this.timers.set(block.timerStart, this.time); // restarts a running one
    block.enter(this.ctx);
    this.entered++;
    this.logEntries.push({ t: this.time, kind: "enter", text: name, block: name });
    this.trimLog();
  }

  private log(kind: LogKind, text: string) {
    this.logEntries.push({ t: this.time, kind, text });
    this.trimLog();
  }

  private trimLog() {
    if (this.logEntries.length > this.logLimit) this.logEntries.splice(0, this.logEntries.length - this.logLimit);
  }
}
