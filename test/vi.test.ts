import { afterEach, describe, expect, test, vi } from "@lightning-js/lightning";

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

  test("expect.poll keeps its own deadline on fake timers", async () => {
    vi.useFakeTimers();
    const poll = expect.poll(() => new Promise(() => {}), { timeout: 10 }).toBe(1);
    const error = await Promise.resolve(poll).catch((error: unknown) => error);
    expect(error instanceof Error && error.message).toBe("expect.poll timed out in 10ms");
  });
});
