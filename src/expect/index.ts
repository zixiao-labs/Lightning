import { inspect } from "../utils/inspect.ts";
import { deepEqual, isAsymmetricMatcher, type AsymmetricMatcherInterface } from "../utils/equality.ts";
export { deepEqual, type AsymmetricMatcherInterface } from "../utils/equality.ts";
import { isMockFunction, lazyMethodGetters } from "../mock/index.ts";
import { isWhenChain } from "../mock/when.ts";
import { getExecutionScope, withExecutionScope, type ExecutionScope } from "../runtime/context.ts";
import { realSetTimeout, realClearTimeout } from "../utils/real-timers.ts";
import {
  addSnapshotSerializer,
  matchSnapshot,
  serializeSnapshot,
  type SnapshotSerializer,
} from "../snapshot/core.ts";

export class LightningAssertionError extends Error {
  diff?: { actual: unknown; expected: unknown };

  constructor(message: string, diff?: { actual: unknown; expected: unknown }) {
    super(message);
    this.name = "AssertionError";
    if (diff) this.diff = diff;
    (
      Error as { captureStackTrace?: (target: object, ctor: unknown) => void }
    ).captureStackTrace?.(this, LightningAssertionError);
  }
}

type ErrorConstructor = abstract new (...args: any[]) => Error;
type MaybePromise<T> = T | Promise<T>;

type MatcherResult = {
  pass: boolean;
  message: () => string;
  actual?: unknown;
  expected?: unknown;
};

type CustomMatcher = (
  this: MatcherContext,
  actual: unknown,
  ...args: unknown[]
) => MaybePromise<MatcherResult>;

interface MatcherContext {
  isNot: boolean;
  equals: typeof deepEqual;
  utils: { stringify: typeof stringify };
}

const customMatchers = new Map<string, CustomMatcher>();

export interface AssertionState {
  count: number;
  expected?: number;
  requireAssertions: boolean;
  softErrors: LightningAssertionError[];
  asyncAssertions?: Array<{ awaited: boolean }>;
}

let fallbackAssertionState: AssertionState = {
  count: 0,
  requireAssertions: false,
  softErrors: [],
};

function currentAssertions(): AssertionState {
  return getExecutionScope()?.assertionState ?? fallbackAssertionState;
}

/** Bind both assertion calls and matcher invocation for browser concurrency. */
export function createScopedExpect(scope: ExecutionScope): ExpectStatic {
  const bind = (value: any): any => {
    if (value instanceof Promise) return value;
    if (isAsymmetricMatcher(value)) return value;
    if (typeof value !== "function" && (typeof value !== "object" || value === null)) return value;
    return new Proxy(value, {
      apply: (target, receiver, args) => withExecutionScope(scope, () => bind(Reflect.apply(target, receiver, args))),
      get: (target, key) => bind(Reflect.get(target, key)),
    });
  };
  return bind(expect);
}

export function startTestAssertions(): void {
  const next = { count: 0, requireAssertions: false, softErrors: [] };
  const scope = getExecutionScope();
  if (scope) scope.assertionState = next;
  else fallbackAssertionState = next;
}

export function finishTestAssertions(): void {
  const assertionState = currentAssertions();
  const errors = [...assertionState.softErrors];
  if (assertionState.asyncAssertions?.some(item => !item.awaited)) {
    errors.push(new LightningAssertionError("Async assertion was not awaited. Use await or return the assertion promise."));
  }
  if (
    assertionState.expected !== undefined &&
    assertionState.count !== assertionState.expected
  ) {
    errors.push(
      new LightningAssertionError(
        `expected ${assertionState.expected} assertion${assertionState.expected === 1 ? "" : "s"}, but ${assertionState.count} ran`,
      ),
    );
  }
  if (assertionState.requireAssertions && assertionState.count === 0) {
    errors.push(
      new LightningAssertionError(
        "expected at least one assertion to be called",
      ),
    );
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new LightningAssertionError(
      errors.map((error) => error.message).join("\n"),
    );
  }
}

function recordAssertion(): void {
  currentAssertions().count++;
}

function trackAsyncAssertion<T>(promise: Promise<T>): Promise<T> {
  const state = getExecutionScope()?.assertionState as AssertionState | undefined;
  if (!state) return promise;
  const entry = { awaited: false };
  (state.asyncAssertions ??= []).push(entry);
  // Keep abandoned rejections from becoming process-level unhandled errors.
  void promise.catch(() => {});
  return new Proxy(promise, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (key === "then" || key === "catch" || key === "finally") entry.awaited = true;
        return Reflect.apply(value, target, args);
      };
    },
  });
}

export function getState(): AssertionState {
  const assertionState = currentAssertions();
  return {
    count: assertionState.count,
    requireAssertions: assertionState.requireAssertions,
    softErrors: [...assertionState.softErrors],
    ...(assertionState.expected === undefined
      ? {}
      : { expected: assertionState.expected }),
  };
}

export function setState(next: Partial<AssertionState>): void {
  Object.assign(currentAssertions(), next);
}

function stringify(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function")
    return value.name ? `[Function ${value.name}]` : "[Function]";
  if (value === undefined) return "undefined";
  return inspect(value, {
    colors: false,
    depth: Number.POSITIVE_INFINITY,
    sorted: true,
  });
}

// ---- asymmetric matchers ----------------------------------------------------

class AnythingMatcher implements AsymmetricMatcherInterface {
  asymmetricMatch(value: unknown): boolean {
    return value !== null && value !== undefined;
  }
  toString(): string {
    return "Anything";
  }
}

class AnyMatcher implements AsymmetricMatcherInterface {
  constructor(private readonly expected: unknown) {}
  asymmetricMatch(value: unknown): boolean {
    if (this.expected === String)
      return typeof value === "string" || value instanceof String;
    if (this.expected === Number)
      return typeof value === "number" || value instanceof Number;
    if (this.expected === Boolean)
      return typeof value === "boolean" || value instanceof Boolean;
    if (this.expected === BigInt) return typeof value === "bigint";
    if (this.expected === Symbol) return typeof value === "symbol";
    if (this.expected === Function) return typeof value === "function";
    if (typeof this.expected === "function")
      return value instanceof (this.expected as new (...args: any[]) => object);
    return false;
  }
  toString(): string {
    return `Any<${(this.expected as { name?: string })?.name ?? stringify(this.expected)}>`;
  }
}

class ObjectContainingMatcher implements AsymmetricMatcherInterface {
  constructor(private readonly sample: Record<string, unknown>) {}
  asymmetricMatch(value: unknown): boolean {
    return subsetEqual(value, this.sample);
  }
  toString(): string {
    return "ObjectContaining";
  }
}

class ArrayContainingMatcher implements AsymmetricMatcherInterface {
  constructor(private readonly sample: readonly unknown[]) {}
  asymmetricMatch(value: unknown): boolean {
    if (!Array.isArray(value)) return false;
    return this.sample.every((expected) =>
      value.some((actual) => deepEqual(actual, expected)),
    );
  }
  toString(): string {
    return "ArrayContaining";
  }
}

class StringContainingMatcher implements AsymmetricMatcherInterface {
  constructor(private readonly sample: string) {}
  asymmetricMatch(value: unknown): boolean {
    return typeof value === "string" && value.includes(this.sample);
  }
  toString(): string {
    return "StringContaining";
  }
}

class StringMatchingMatcher implements AsymmetricMatcherInterface {
  private readonly pattern: RegExp;
  constructor(sample: string | RegExp) {
    this.pattern = typeof sample === "string" ? new RegExp(sample) : sample;
  }
  asymmetricMatch(value: unknown): boolean {
    return typeof value === "string" && this.pattern.test(value);
  }
  toString(): string {
    return "StringMatching";
  }
}

function subsetEqual(actual: unknown, expected: unknown): boolean {
  if (isAsymmetricMatcher(expected)) return expected.asymmetricMatch(actual);
  if (typeof expected !== "object" || expected === null)
    return deepEqual(actual, expected);
  if (typeof actual !== "object" || actual === null) return false;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.every((item, index) => subsetEqual(actual[index], item))
    );
  }
  return Reflect.ownKeys(expected).every(
    (key) =>
      Object.prototype.hasOwnProperty.call(actual, key) &&
      subsetEqual(
        (actual as Record<PropertyKey, unknown>)[key],
        (expected as Record<PropertyKey, unknown>)[key],
      ),
  );
}

function getPathValue(
  value: unknown,
  propertyPath: string | readonly (string | number)[],
): { found: boolean; value: unknown } {
  const parts =
    typeof propertyPath === "string"
      ? propertyPath.split(".").filter(Boolean)
      : [...propertyPath];
  let cursor = value as Record<PropertyKey, unknown> | null | undefined;
  for (const part of parts) {
    if (cursor == null || !(part in Object(cursor)))
      return { found: false, value: undefined };
    cursor = Object(cursor)[part] as Record<PropertyKey, unknown>;
  }
  return { found: true, value: cursor };
}

function makeError(
  message: string,
  diff?: { actual: unknown; expected: unknown },
): LightningAssertionError {
  return new LightningAssertionError(message, diff);
}

function failOrSoft(
  message: string,
  soft: boolean,
  diff?: { actual: unknown; expected: unknown },
): void {
  const error = makeError(message, diff);
  if (soft) currentAssertions().softErrors.push(error);
  else throw error;
}

function check(
  pass: boolean,
  negated: boolean,
  soft: boolean,
  positiveMsg: () => string,
  negativeMsg: () => string,
  diff?: { actual: unknown; expected: unknown },
): void {
  recordAssertion();
  if (negated ? pass : !pass) {
    failOrSoft(
      negated ? negativeMsg() : positiveMsg(),
      soft,
      negated ? undefined : diff,
    );
  }
}

type MatcherName = keyof typeof builtinMatchers;

export type Matchers = Record<
  MatcherName,
  (...args: any[]) => void | Promise<void>
> & {
  readonly not: Matchers;
  readonly resolves: Matchers;
  readonly rejects: Matchers;
  [customMatcher: string]: unknown;
};

function ensureMock(actual: unknown): asserts actual is {
  mock: {
    calls: unknown[][];
    results: Array<{ type: string; value: unknown }>;
  };
} {
  if (!isMockFunction(actual))
    throw makeError(`expected ${stringify(actual)} to be a mock function`);
}

function thrownError(actual: unknown): { threw: boolean; value?: unknown } {
  if (typeof actual !== "function")
    throw makeError(
      `expected a function to call, received ${stringify(actual)}`,
    );
  try {
    (actual as () => unknown)();
    return { threw: false };
  } catch (error) {
    return { threw: true, value: error };
  }
}

function matchesThrown(
  value: unknown,
  expected?: string | RegExp | ErrorConstructor | Error,
): boolean {
  if (expected === undefined) return true;
  const message = value instanceof Error ? value.message : String(value);
  if (typeof expected === "string") return message.includes(expected);
  if (expected instanceof RegExp) return expected.test(message);
  if (expected instanceof Error)
    return value instanceof Error && value.message === expected.message;
  if (typeof expected === "function") return value instanceof expected;
  return false;
}

interface MatcherInput {
  actual: unknown;
  negated: boolean;
  soft: boolean;
}

function defineBuiltinMatchers() {
  return {
    toBe(expected: unknown) {
      const { actual, negated, soft } = this;
      check(
        Object.is(actual, expected),
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to be ${stringify(expected)} (Object.is)`,
        () => `expected ${stringify(actual)} not to be ${stringify(expected)}`,
        { actual, expected },
      );
    },

    toEqual(expected: unknown) {
      const { actual, negated, soft } = this;
      check(
        deepEqual(actual, expected),
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to deeply equal ${stringify(expected)}`,
        () => `expected value not to deeply equal ${stringify(expected)}`,
        { actual, expected },
      );
    },

    toStrictEqual(expected: unknown) {
      const { actual, negated, soft } = this;
      (
        buildSyncMatchers(actual, negated, soft).toEqual as (
          expected: unknown,
        ) => void
      )(expected);
    },

    toMatchObject(expected: unknown) {
      const { actual, negated, soft } = this;
      check(
        subsetEqual(actual, expected),
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to match object ${stringify(expected)}`,
        () =>
          `expected ${stringify(actual)} not to match object ${stringify(expected)}`,
        { actual, expected },
      );
    },

    toBeTruthy() {
      const { actual, negated, soft } = this;
      check(
        Boolean(actual),
        negated,
        soft,
        () => `expected ${stringify(actual)} to be truthy`,
        () => `expected ${stringify(actual)} not to be truthy`,
      );
    },

    toBeFalsy() {
      const { actual, negated, soft } = this;
      check(
        !actual,
        negated,
        soft,
        () => `expected ${stringify(actual)} to be falsy`,
        () => `expected ${stringify(actual)} not to be falsy`,
      );
    },

    toBeDefined() {
      const { actual, negated, soft } = this;
      check(
        actual !== undefined,
        negated,
        soft,
        () => "expected value to be defined",
        () => "expected value not to be defined",
      );
    },

    toBeUndefined() {
      const { actual, negated, soft } = this;
      check(
        actual === undefined,
        negated,
        soft,
        () => `expected ${stringify(actual)} to be undefined`,
        () => "expected value not to be undefined",
      );
    },

    toBeNull() {
      const { actual, negated, soft } = this;
      check(
        actual === null,
        negated,
        soft,
        () => `expected ${stringify(actual)} to be null`,
        () => "expected value not to be null",
      );
    },

    toBeNaN() {
      const { actual, negated, soft } = this;
      check(
        Number.isNaN(actual),
        negated,
        soft,
        () => `expected ${stringify(actual)} to be NaN`,
        () => "expected value not to be NaN",
      );
    },

    toBeGreaterThan(expected: number | bigint) {
      const { actual, negated, soft } = this;
      check(
        (actual as number | bigint) > expected,
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to be greater than ${stringify(expected)}`,
        () =>
          `expected ${stringify(actual)} not to be greater than ${stringify(expected)}`,
      );
    },

    toBeGreaterThanOrEqual(expected: number | bigint) {
      const { actual, negated, soft } = this;
      check(
        (actual as number | bigint) >= expected,
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to be greater than or equal to ${stringify(expected)}`,
        () =>
          `expected ${stringify(actual)} not to be greater than or equal to ${stringify(expected)}`,
      );
    },

    toBeLessThan(expected: number | bigint) {
      const { actual, negated, soft } = this;
      check(
        (actual as number | bigint) < expected,
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to be less than ${stringify(expected)}`,
        () =>
          `expected ${stringify(actual)} not to be less than ${stringify(expected)}`,
      );
    },

    toBeLessThanOrEqual(expected: number | bigint) {
      const { actual, negated, soft } = this;
      check(
        (actual as number | bigint) <= expected,
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to be less than or equal to ${stringify(expected)}`,
        () =>
          `expected ${stringify(actual)} not to be less than or equal to ${stringify(expected)}`,
      );
    },

    toBeCloseTo(expected: number, precision = 2) {
      const { actual, negated, soft } = this;
      const tolerance = 10 ** -precision / 2;
      check(
        typeof actual === "number" && Math.abs(actual - expected) < tolerance,
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to be close to ${expected} with ${precision} digits`,
        () => `expected ${stringify(actual)} not to be close to ${expected}`,
      );
    },

    toContain(expected: unknown) {
      const { actual, negated, soft } = this;
      const pass =
        typeof actual === "string"
          ? actual.includes(String(expected))
          : Array.isArray(actual)
            ? actual.some((item) => Object.is(item, expected))
            : actual instanceof Set
              ? actual.has(expected)
              : false;
      check(
        pass,
        negated,
        soft,
        () => `expected ${stringify(actual)} to contain ${stringify(expected)}`,
        () =>
          `expected ${stringify(actual)} not to contain ${stringify(expected)}`,
      );
    },

    toContainEqual(expected: unknown) {
      const { actual, negated, soft } = this;
      const values = Array.isArray(actual)
        ? actual
        : actual instanceof Set
          ? [...actual]
          : [];
      check(
        values.some((item) => deepEqual(item, expected)),
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to contain equal ${stringify(expected)}`,
        () =>
          `expected ${stringify(actual)} not to contain equal ${stringify(expected)}`,
      );
    },

    toHaveLength(expected: number) {
      const { actual, negated, soft } = this;
      const length = (actual as { length?: unknown })?.length;
      check(
        length === expected,
        negated,
        soft,
        () => `expected ${stringify(actual)} to have length ${expected}`,
        () => `expected ${stringify(actual)} not to have length ${expected}`,
        { actual: length, expected },
      );
    },

    toHaveProperty(
      propertyPath: string | readonly (string | number)[],
      expected?: unknown,
    ) {
      const { actual, negated, soft } = this;
      const result = getPathValue(actual, propertyPath);
      const pass =
        arguments.length >= 2
          ? result.found && deepEqual(result.value, expected)
          : result.found;
      check(
        pass,
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to have property ${stringify(propertyPath)}`,
        () =>
          `expected ${stringify(actual)} not to have property ${stringify(propertyPath)}`,
        { actual: result.value, expected },
      );
    },

    toMatch(expected: string | RegExp) {
      const { actual, negated, soft } = this;
      const received = String(actual);
      const pass =
        typeof expected === "string"
          ? received.includes(expected)
          : expected.test(received);
      check(
        pass,
        negated,
        soft,
        () => `expected ${stringify(actual)} to match ${stringify(expected)}`,
        () =>
          `expected ${stringify(actual)} not to match ${stringify(expected)}`,
      );
    },

    toThrow(expected?: string | RegExp | ErrorConstructor | Error) {
      const { actual, negated, soft } = this;
      const thrown = thrownError(actual);
      const pass = thrown.threw && matchesThrown(thrown.value, expected);
      check(
        pass,
        negated,
        soft,
        () =>
          `expected function to throw ${expected === undefined ? "" : stringify(expected)}`.trim(),
        () =>
          `expected function not to throw ${expected === undefined ? "" : stringify(expected)}`.trim(),
      );
    },

    toThrowError(expected?: string | RegExp | ErrorConstructor | Error) {
      const { actual, negated, soft } = this;
      (
        buildSyncMatchers(actual, negated, soft).toThrow as (
          expected?: string | RegExp | ErrorConstructor | Error,
        ) => void
      )(expected);
    },

    toBeInstanceOf(expected: new (...args: any[]) => object) {
      const { actual, negated, soft } = this;
      check(
        actual instanceof expected,
        negated,
        soft,
        () =>
          `expected ${stringify(actual)} to be instance of ${expected.name}`,
        () =>
          `expected ${stringify(actual)} not to be instance of ${expected.name}`,
      );
    },

    toBeTypeOf(expected: string) {
      const { actual, negated, soft } = this;
      check(
        typeof actual === expected,
        negated,
        soft,
        () => `expected ${stringify(actual)} to be typeof ${expected}`,
        () => `expected ${stringify(actual)} not to be typeof ${expected}`,
      );
    },

    toHaveBeenExhausted() {
      const { actual, negated, soft } = this;
      if (!isWhenChain(actual)) throw new TypeError("toHaveBeenExhausted expects a vi.when chain");
      check(actual.exhausted, negated, soft,
        () => "expected all vi.when actions to have been exhausted",
        () => "expected some vi.when actions not to have been exhausted");
    },

    toHaveBeenCalled() {
      const { actual, negated, soft } = this;
      ensureMock(actual);
      check(
        actual.mock.calls.length > 0,
        negated,
        soft,
        () => "expected mock to have been called",
        () => "expected mock not to have been called",
      );
    },

    toHaveBeenCalledTimes(expected: number) {
      const { actual, negated, soft } = this;
      ensureMock(actual);
      check(
        actual.mock.calls.length === expected,
        negated,
        soft,
        () =>
          `expected mock to be called ${expected} times, received ${actual.mock.calls.length}`,
        () => `expected mock not to be called ${expected} times`,
        { actual: actual.mock.calls.length, expected },
      );
    },

    toHaveBeenCalledWith(...expected: unknown[]) {
      const { actual, negated, soft } = this;
      ensureMock(actual);
      check(
        actual.mock.calls.some((call) => deepEqual(call, expected)),
        negated,
        soft,
        () => `expected mock to have been called with ${stringify(expected)}`,
        () =>
          `expected mock not to have been called with ${stringify(expected)}`,
      );
    },

    toHaveBeenLastCalledWith(...expected: unknown[]) {
      const { actual, negated, soft } = this;
      ensureMock(actual);
      const last = actual.mock.calls.at(-1);
      check(
        deepEqual(last, expected),
        negated,
        soft,
        () => `expected last mock call to equal ${stringify(expected)}`,
        () => `expected last mock call not to equal ${stringify(expected)}`,
        { actual: last, expected },
      );
    },

    toHaveBeenNthCalledWith(nth: number, ...expected: unknown[]) {
      const { actual, negated, soft } = this;
      ensureMock(actual);
      const call = actual.mock.calls[nth - 1];
      check(
        deepEqual(call, expected),
        negated,
        soft,
        () => `expected mock call ${nth} to equal ${stringify(expected)}`,
        () => `expected mock call ${nth} not to equal ${stringify(expected)}`,
        { actual: call, expected },
      );
    },

    toHaveReturned() {
      const { actual, negated, soft } = this;
      ensureMock(actual);
      check(
        actual.mock.results.some((result) => result.type === "return"),
        negated,
        soft,
        () => "expected mock to have returned",
        () => "expected mock not to have returned",
      );
    },

    toHaveReturnedTimes(expected: number) {
      const { actual, negated, soft } = this;
      ensureMock(actual);
      const actualReturns = actual.mock.results.filter(
        (result) => result.type === "return",
      ).length;
      check(
        actualReturns === expected,
        negated,
        soft,
        () =>
          `expected mock to return ${expected} times, received ${actualReturns}`,
        () => `expected mock not to return ${expected} times`,
        { actual: actualReturns, expected },
      );
    },

    toHaveReturnedWith(expected: unknown) {
      const { actual, negated, soft } = this;
      ensureMock(actual);
      check(
        actual.mock.results.some(
          (result) =>
            result.type === "return" && deepEqual(result.value, expected),
        ),
        negated,
        soft,
        () => `expected mock to have returned with ${stringify(expected)}`,
        () => `expected mock not to have returned with ${stringify(expected)}`,
      );
    },

    toHaveLastReturnedWith(expected: unknown) {
      const { actual, negated, soft } = this;
      ensureMock(actual);
      const last = [...actual.mock.results]
        .reverse()
        .find((result) => result.type === "return");
      check(
        deepEqual(last?.value, expected),
        negated,
        soft,
        () => `expected last mock return to equal ${stringify(expected)}`,
        () => `expected last mock return not to equal ${stringify(expected)}`,
        { actual: last?.value, expected },
      );
    },

    toMatchSnapshot(hint?: string) {
      const { actual, negated, soft } = this;
      recordAssertion();
      const result = matchSnapshot(actual, hint);
      if (negated ? result.pass : !result.pass) {
        failOrSoft(
          negated
            ? `expected snapshot ${result.key} not to match`
            : `snapshot ${result.key} mismatched`,
          soft,
          { actual: result.actual, expected: result.expected },
        );
      }
    },

    toMatchInlineSnapshot(inline?: string) {
      const { actual, negated, soft } = this;
      if (inline === undefined) {
        (
          buildSyncMatchers(actual, negated, soft).toMatchSnapshot as (
            hint?: string,
          ) => void
        )("inline");
        return;
      }
      const received = serializeSnapshot(actual).trim();
      const expected = inline.trim();
      check(
        received === expected,
        negated,
        soft,
        () => "inline snapshot mismatched",
        () => "expected inline snapshot not to match",
        { actual: received, expected },
      );
    },
  } satisfies ThisType<MatcherInput>;
}

const builtinMatchers = defineBuiltinMatchers();
type MatcherMethod = (this: MatcherInput, ...args: any[]) => void | Promise<void>;

// A typical expect() uses only one of the built-ins. Bind it on first access
// so destructured methods still work, without creating every other closure.
class MatcherChain {
  readonly #input: MatcherInput;
  readonly #bound: Record<string, Matchers[MatcherName]> = Object.create(null);

  constructor(input: MatcherInput) {
    this.#input = input;
  }

  get not() {
    const { actual, negated, soft } = this.#input;
    return buildSyncMatchers(actual, !negated, soft);
  }

  get resolves() {
    const { actual, negated, soft } = this.#input;
    return buildPromiseMatchers(Promise.resolve(actual), "resolves", negated, soft);
  }

  get rejects() {
    const { actual, negated, soft } = this.#input;
    return buildPromiseMatchers(Promise.resolve(actual), "rejects", negated, soft);
  }

  static install(name: string, matcher: MatcherMethod) {
    function get(this: MatcherChain) {
      return this.#bound[name] ??= matcher.bind(this.#input);
    }
    lazyMethodGetters.add(get);
    Object.defineProperty(this.prototype, name, {
      enumerable: true,
      get,
      set(this: MatcherChain, value: Matchers[MatcherName]) {
        this.#bound[name] = value;
      },
    });
  }
}

for (const [name, matcher] of Object.entries(builtinMatchers)) MatcherChain.install(name, matcher);
let CurrentMatcherChain = MatcherChain;
let matcherNames = Object.keys(builtinMatchers);

function buildSyncMatchers(actual: unknown, negated: boolean, soft: boolean): Matchers {
  return new CurrentMatcherChain({ actual, negated, soft }) as unknown as Matchers;
}

function extend(matchers: Record<string, CustomMatcher>): void {
  for (const [name, matcher] of Object.entries(matchers)) customMatchers.set(name, matcher);
  // Existing chains keep their original methods, even when overriding a built-in.
  class ExtendedChain extends MatcherChain {}
  for (const [name, matcher] of customMatchers) {
    ExtendedChain.install(name, function (...args: unknown[]) {
      const { actual, negated, soft } = this;
      recordAssertion();
      const context: MatcherContext = {
        isNot: negated,
        equals: deepEqual,
        utils: { stringify },
      };
      const handle = (result: MatcherResult): void => {
        if (negated ? result.pass : !result.pass) {
          failOrSoft(
            result.message(),
            soft,
            negated
              ? undefined
              : { actual: result.actual, expected: result.expected },
          );
        }
      };
      const result = matcher.call(context, actual, ...args);
      if (
        result &&
        typeof (result as Promise<MatcherResult>).then === "function"
      ) {
        const scope = getExecutionScope();
        return trackAsyncAssertion((result as Promise<MatcherResult>).then(result =>
          scope ? withExecutionScope(scope, () => handle(result)) : handle(result)));
      }
      handle(result as MatcherResult);
    });
  }
  CurrentMatcherChain = ExtendedChain;
  matcherNames = [...new Set([...Object.keys(builtinMatchers), ...customMatchers.keys()])];
}

function buildPromiseMatchers(
  promise: Promise<unknown>,
  mode: "resolves" | "rejects",
  negated: boolean,
  soft: boolean,
): Matchers {
  const getActual = async () => {
    try {
      const value = await promise;
      if (mode === "rejects")
        throw makeError(
          `expected promise to reject, but resolved with ${stringify(value)}`,
        );
      return value;
    } catch (error) {
      if (mode === "rejects" && !(error instanceof LightningAssertionError))
        return error;
      if (mode === "resolves")
        throw makeError(
          `expected promise to resolve, but rejected with ${stringify(error)}`,
        );
      throw error;
    }
  };
  return buildAsyncMatchers(getActual, negated, soft, mode);
}

function buildAsyncMatchers(
  getActual: () => Promise<unknown>,
  negated: boolean,
  soft: boolean,
  promiseMode?: "resolves" | "rejects",
): Matchers {
  const asyncMatchers: Partial<Matchers> = {
    get not() {
      return buildAsyncMatchers(getActual, !negated, soft, promiseMode);
    },
    get resolves() {
      return buildPromiseMatchers(getActual(), "resolves", negated, soft);
    },
    get rejects() {
      return buildPromiseMatchers(getActual(), "rejects", negated, soft);
    },
  };
  for (const name of matcherNames) {
    (asyncMatchers as Record<string, unknown>)[name] = (
      ...args: unknown[]
    ) => {
      const scope = getExecutionScope();
      return trackAsyncAssertion((async () => {
        const value = await getActual();
        const execute = () => {
          if (
            promiseMode === "rejects" &&
            (name === "toThrow" || name === "toThrowError")
          ) {
            const expected = args[0] as
              | string
              | RegExp
              | ErrorConstructor
              | Error
              | undefined;
            check(
              matchesThrown(value, expected),
              negated,
              soft,
              () =>
                `expected promise rejection to throw ${expected === undefined ? "" : stringify(expected)}`.trim(),
              () =>
                `expected promise rejection not to throw ${expected === undefined ? "" : stringify(expected)}`.trim(),
            );
            return;
          }
          const matcher = (
            buildSyncMatchers(value, negated, soft) as Record<
              string,
              ((...a: unknown[]) => unknown) | undefined
            >
          )[name];
          if (!matcher) throw new Error(`Unknown matcher: ${String(name)}`);
          return matcher(...args);
        };
        return scope ? withExecutionScope(scope, execute) : execute();
      })());
    };
  }
  return asyncMatchers as Matchers;
}

function buildPollMatchers(
  factory: (context: { signal: AbortSignal }) => unknown | Promise<unknown>,
  options: { timeout?: number; interval?: number },
  negated: boolean,
  soft: boolean,
): Matchers {
  const timeout = options.timeout ?? 1000;
  const interval = options.interval ?? 50;
  const pollMatchers: Partial<Matchers> = {
    get not() {
      return buildPollMatchers(factory, options, !negated, soft);
    },
    get resolves(): Matchers {
      throw new Error("expect.poll does not support resolves");
    },
    get rejects(): Matchers {
      throw new Error("expect.poll does not support rejects");
    },
  };
  for (const name of matcherNames) {
    (pollMatchers as Record<string, unknown>)[name] = (
      ...args: unknown[]
    ) => {
      const scope = getExecutionScope();
      return trackAsyncAssertion((async () => {
        const controller = new AbortController();
        const timeoutError = new LightningAssertionError(`expect.poll timed out in ${timeout}ms`);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let pause: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<never>((_resolve, reject) => {
          timer = realSetTimeout(() => {
            controller.abort();
            reject(timeoutError);
          }, timeout);
        });
        let lastError: unknown;
        try {
          while (!controller.signal.aborted) {
            try {
              const value = await Promise.race([
                Promise.resolve().then(() => factory({ signal: controller.signal })),
                expired,
              ]);
              const matcher = (
                buildSyncMatchers(value, negated, false) as Record<
                  string,
                  ((...a: unknown[]) => unknown) | undefined
                >
              )[name];
              if (!matcher) throw new Error(`Unknown matcher: ${String(name)}`);
              const invoke = () => matcher(...args);
              await Promise.race([
                Promise.resolve(scope ? withExecutionScope(scope, invoke) : invoke()),
                expired,
              ]);
              return;
            } catch (error) {
              if (controller.signal.aborted) break;
              lastError = error;
              await Promise.race([
                new Promise<void>((resolve) => { pause = realSetTimeout(resolve, interval); }),
                expired.catch(() => undefined),
              ]);
            }
          }
          if (lastError instanceof LightningAssertionError && soft) {
            const error = lastError;
            const record = () => { currentAssertions().softErrors.push(error); };
            if (scope) withExecutionScope(scope, record);
            else record();
            return;
          }
          throw lastError ?? timeoutError;
        } finally {
          if (timer !== undefined) realClearTimeout(timer);
          if (pause !== undefined) realClearTimeout(pause);
          controller.abort();
        }
      })());
    };
  }
  return pollMatchers as Matchers;
}

export interface ExpectStatic {
  (actual: unknown): Matchers;
  soft(actual: unknown): Matchers;
  poll(
    factory: (context: { signal: AbortSignal }) => unknown | Promise<unknown>,
    options?: { timeout?: number; interval?: number },
  ): Matchers;
  extend(matchers: Record<string, CustomMatcher>): void;
  assertions(count: number): void;
  hasAssertions(): void;
  anything(): AsymmetricMatcherInterface;
  any(expected: unknown): AsymmetricMatcherInterface;
  objectContaining(sample: Record<string, unknown>): AsymmetricMatcherInterface;
  arrayContaining(sample: readonly unknown[]): AsymmetricMatcherInterface;
  stringContaining(sample: string): AsymmetricMatcherInterface;
  stringMatching(sample: string | RegExp): AsymmetricMatcherInterface;
  addSnapshotSerializer(serializer: SnapshotSerializer): void;
  getState(): AssertionState;
  setState(state: Partial<AssertionState>): void;
  unreachable(message?: string): never;
}

export const expect = Object.assign(
  (actual: unknown) => buildSyncMatchers(actual, false, false),
  {
    soft: (actual: unknown) => buildSyncMatchers(actual, false, true),
    poll: (
      factory: (context: { signal: AbortSignal }) => unknown | Promise<unknown>,
      options: { timeout?: number; interval?: number } = {},
    ) => buildPollMatchers(factory, options, false, false),
    extend,
    assertions(count: number) {
      currentAssertions().expected = count;
    },
    hasAssertions() {
      currentAssertions().requireAssertions = true;
    },
    anything: () => new AnythingMatcher(),
    any: (expected: unknown) => new AnyMatcher(expected),
    objectContaining: (sample: Record<string, unknown>) =>
      new ObjectContainingMatcher(sample),
    arrayContaining: (sample: readonly unknown[]) =>
      new ArrayContainingMatcher(sample),
    stringContaining: (sample: string) => new StringContainingMatcher(sample),
    stringMatching: (sample: string | RegExp) =>
      new StringMatchingMatcher(sample),
    addSnapshotSerializer,
    getState,
    setState,
    unreachable(message = "expected code path to be unreachable"): never {
      throw new LightningAssertionError(message);
    },
  },
) as ExpectStatic;
