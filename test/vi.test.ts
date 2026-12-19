import { afterEach, describe, expect, test, vi } from "@lightning-js/lightning";
import { setTimeout as delay } from "node:timers/promises";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("vi runtime", () => {
  test("vi.fn tracks calls and return values", () => {
    const add = vi.fn((a: number, b: number) => a + b).mockName("add");
    expect(add(1, 2)).toBe(3);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(1, 2);
    expect(add).toHaveReturnedWith(3);
    expect(add.getMockName()).toBe("add");
  });

  test("vi.spyOn restores original methods", () => {
    const target = {
      greet(name: string) {
        return `hello ${name}`;
      },
    };
    const spy = vi.spyOn(target, "greet").mockReturnValue("mocked");
    expect(target.greet("amiya")).toBe("mocked");
    expect(spy).toHaveBeenCalledWith("amiya");
    spy.mockRestore();
    expect(target.greet("amiya")).toBe("hello amiya");
  });

  test("vi.spyOn shadows a lazy matcher on just one chain", () => {
    const chain = expect(1);
    const spy = vi.spyOn(chain, "toBe");
    chain.toBe(1);
    expect(2).toBe(2);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(Object.hasOwn(chain, "toBe")).toBe(false);
    chain.toBe(1);
  });

  test("stubGlobal and stubEnv are reversible", () => {
    vi.stubGlobal("__LIGHTNING_TEST_GLOBAL__", 123);
    expect((globalThis as any).__LIGHTNING_TEST_GLOBAL__).toBe(123);

    vi.stubEnv("LIGHTNING_TEST_ENV", "yes");
    expect(process.env.LIGHTNING_TEST_ENV).toBe("yes");
  });

  test("fake timers advance timeout, interval and Date.now", () => {
    vi.useFakeTimers({ now: new Date("2024-01-01T00:00:00Z") });
    const calls: string[] = [];
    setTimeout(() => calls.push("timeout"), 50);
    const interval = setInterval(() => calls.push(`interval:${Date.now()}`), 25);

    vi.advanceTimersByTime(25);
    expect(calls).toEqual(["interval:1704067200025"]);
    vi.advanceTimersByTime(25);
    expect(calls).toEqual(["interval:1704067200025", "timeout", "interval:1704067200050"]);
    clearInterval(interval);
  });

  test("system time mocks Date without installing fake timers and preserves delays when changed", async () => {
    const now = 1704067200025;
    vi.setSystemTime({ epochMilliseconds: now });
    expect(Date.now()).toBe(now);
    expect(Date()).toBe(new Date(now).toString());
    expect(vi.getMockedSystemTime()?.getTime()).toBe(now);
    expect(vi.isFakeTimers()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1));
    vi.useFakeTimers();
    const callback = vi.fn();
    setTimeout(callback, 10);
    vi.setSystemTime(now + 1000);
    vi.advanceTimersByTime(9);
    expect(callback).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  test("running pending fake timers leaves a finite clock and honors self-cancellation", () => {
    vi.useFakeTimers({ now: 0 });
    const callback = vi.fn();
    const id = setInterval(() => { callback(); clearInterval(id); }, 0);
    setTimeout(() => setTimeout(callback, 5), 2);
    vi.runOnlyPendingTimers();
    expect(Date.now()).toBe(2);
    expect(callback).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5);
    expect(callback).toHaveBeenCalledTimes(2);
  });

  test.for([10_000, -10_000])("advancing preserves elapsed timer delays when a callback sets time to %i", (time) => {
    vi.useFakeTimers({ now: 100 });
    const calls: number[] = [];
    setTimeout(() => vi.setSystemTime(time), 10);
    setTimeout(() => calls.push(Date.now()), 17);
    setTimeout(() => calls.push(Date.now()), 25);
    vi.advanceTimersByTime(20);
    expect(calls).toEqual([time + 7]);
    expect(Date.now()).toBe(time + 10);
    vi.advanceTimersByTime(5);
    expect(calls).toEqual([time + 7, time + 15]);
  });

  test("a new fake timer session does not inherit the previous clock shift", () => {
    vi.useFakeTimers({ now: -8_640_000_000_000_000 });
    vi.setSystemTime(8_640_000_000_000_000);
    vi.useRealTimers();

    vi.useFakeTimers({ now: 100 });
    const callback = vi.fn();
    setTimeout(() => vi.setSystemTime(10_001), 10);
    setTimeout(callback, 21);
    vi.advanceTimersByTime(20);
    expect(Date.now()).toBe(10_011);
    expect(callback).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  test("waitFor rejects an exception from a timer instead of retrying the callback", async () => {
    vi.useFakeTimers({ now: 0 });
    setTimeout(() => { throw new Error("timer failed"); }, 1);
    const callback = vi.fn(() => "ready");
    await expect(vi.waitFor(callback, { interval: 1 })).rejects.toThrow("timer failed");
    expect(callback).toHaveBeenCalledTimes(0);
  });

  test("waitFor retries errors and waitUntil polls truthy values with fake timers", async () => {
    vi.useFakeTimers({ now: 0 });
    let ready = false;
    setTimeout(() => { ready = true; }, 10);
    const value = await vi.waitFor(() => {
      if (!ready) throw new Error("not ready");
      return false;
    }, { interval: 4, timeout: 250 });
    expect(value).toBe(false);
    expect(await vi.waitUntil(async () => ready && "ready", 100)).toBe("ready");
    await expect(vi.waitUntil(() => { throw new Error("broken"); }, { message: "waiting for data" }))
      .rejects.toThrow("waiting for data: broken");
    await expect(vi.waitFor(() => new Promise(() => {}), { timeout: 10, message: "waiting for API" }))
      .rejects.toThrow("waiting for API: Timed out");
  });

  test.for(["waitFor", "waitUntil"] as const)("%s advances fake timers during async checks without overlapping", async (method) => {
    vi.useFakeTimers({ now: 0 });
    let inFlight = 0;
    let maxInFlight = 0;
    let attempts = 0;
    const result = await vi[method](async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 3));
      inFlight--;
      if (++attempts < 2) {
        if (method === "waitFor") throw new Error("not ready");
        return false;
      }
      return "ready";
    }, { interval: 1, timeout: 500 });
    expect(result).toBe("ready");
    expect(maxInFlight).toBe(1);
    expect(attempts).toBe(2);
    const finished = Date.now();
    await delay(10);
    expect(Date.now()).toBe(finished);
  });

  test.for(["exception", "timeout"] as const)("fake-clock polling stops after %s", async (ending) => {
    vi.useFakeTimers({ now: 0 });
    const pending = vi.waitUntil(() => new Promise((_, reject) => {
      if (ending === "exception") setTimeout(() => reject(new Error("broken")), 3);
    }), { interval: 1, timeout: ending === "timeout" ? 25 : 500 });
    await expect(pending).rejects.toThrow(ending === "timeout" ? "Timed out" : "broken");
    const finished = Date.now();
    await delay(10);
    expect(Date.now()).toBe(finished);
  });

  test("expect.poll keeps its own deadline on fake timers", async () => {
    vi.useFakeTimers();
    const poll = expect.poll(() => new Promise(() => {}), { timeout: 10 }).toBe(1);
    const error = await Promise.resolve(poll).catch((error: unknown) => error);
    expect(error instanceof Error && error.message).toBe("expect.poll timed out in 10ms");
  });
});
