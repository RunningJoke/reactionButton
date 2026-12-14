import { describe, expect, it } from "vitest";
import { PROGRAM_FORMAT, programFormatOf, validateProgram, type Issue } from "./index";

const PATH = "/prog/t.json";

function validate(blocks: unknown[], programFormat?: number, variables?: Record<string, number>): Issue[] {
  const files: Record<string, string> = { [PATH]: JSON.stringify({ version: 1, name: "T", variables, blocks }) };
  return validateProgram(PATH, (p) => files[p], { programFormat }).issues;
}
const codes = (issues: Issue[], severity: Issue["severity"]) => issues.filter((i) => i.severity === severity).map((i) => i.code);
const LED = { name: "L", type: "led", color: "off" };

describe("program format 7 (countdown part-way, #156)", () => {
  it("is the app's format", () => {
    expect(PROGRAM_FORMAT).toBeGreaterThanOrEqual(7);
  });

  it("programFormatOf: countdownTotalMs needs 7", () => {
    expect(programFormatOf({ blocks: [{ name: "D", type: "delay", ms: 1000, countdown: "drain" }] })).toBe(3);
    expect(programFormatOf({ blocks: [{ name: "D", type: "delay", ms: 1000, countdown: "drain", countdownTotalMs: 5000 }] })).toBe(7);
  });

  it("accepts countdownTotalMs on delay, button and remotePress, also as a variable", () => {
    const vars = { TOTAL: 300000, LEFT: 120000 };
    const blocks = [
      { name: "D", type: "delay", ms: 1000, countdown: "drain", countdownTotalMs: 5000, next: "B" },
      { name: "B", type: "button", timeoutMs: "LEFT", countdown: "fill", countdownTotalMs: "TOTAL", next: "R" },
      { name: "R", type: "remotePress", pod: 0, timeoutMs: "LEFT", countdown: "drain", countdownTotalMs: "TOTAL", next: "L", timeout: "L" },
      LED,
    ];
    expect(codes(validate(blocks, 7, vars), "error")).toEqual([]);
  });

  it("an older pod ignores it: a warning, no error", () => {
    const issues = validate([{ name: "D", type: "delay", ms: 1000, countdown: "drain", countdownTotalMs: 5000, next: "L" }, LED], 6);
    expect(codes(issues, "error")).toEqual([]);
    expect(codes(issues, "warning")).toContain("fieldNeedsFormat");
  });
});

describe("program format 7 (trafficLight switch points, #157)", () => {
  const effect = (fields: Record<string, unknown>, format?: number) =>
    validate([{ name: "E", type: "effect", effect: "trafficLight", durationMs: 30000, next: "L", ...fields }, LED], format, { RED: 3000 });

  it("programFormatOf: yellowAtMs / redAtMs need 7", () => {
    expect(programFormatOf({ blocks: [{ name: "E", type: "effect", effect: "trafficLight", durationMs: 1000 }] })).toBe(3);
    expect(programFormatOf({ blocks: [{ name: "E", type: "effect", effect: "trafficLight", durationMs: 1000, redAtMs: 200 }] })).toBe(7);
    expect(programFormatOf({ blocks: [{ name: "B", type: "button", timeoutMs: 1000, countdown: "trafficLight", yellowAtMs: 500 }] })).toBe(7);
  });

  it("accepts numbers and variables, red not before yellow", () => {
    expect(codes(effect({ yellowAtMs: 10000, redAtMs: "RED" }, 7), "error")).toEqual([]);
    expect(codes(effect({ yellowAtMs: 10000, redAtMs: 10000 }, 7), "error")).toEqual([]);
    expect(codes(effect({ redAtMs: 3000 }, 7), "error")).toEqual([]);
  });

  it("rejects red before yellow (two numbers)", () => {
    expect(codes(effect({ yellowAtMs: 3000, redAtMs: 10000 }, 7), "error")).toEqual(["trafficLightOrder"]);
  });

  it("an older pod shows thirds: a warning", () => {
    const issues = effect({ yellowAtMs: 10000 }, 6);
    expect(codes(issues, "error")).toEqual([]);
    expect(codes(issues, "warning")).toContain("fieldNeedsFormat");
  });
});
