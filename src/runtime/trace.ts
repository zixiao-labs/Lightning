import type { Attributes, Context, Span } from "@opentelemetry/api";
import type { FileResult, RunSummary, TestError } from "../types.ts";
import { fileFailed } from "../reporters/summary.ts";

type Api = typeof import("@opentelemetry/api");
export type TraceCarrier = Record<string, string>;

/** Explicit parents keep sibling attempts independent, even without async context in a browser. */
export class Trace {
  constructor(
    private readonly api?: Api,
    private readonly context?: Context,
    private readonly span?: Span,
  ) {}

  static from(api: Api, carrier: TraceCarrier): Trace {
    return new Trace(api, api.propagation.extract(api.context.active(), carrier));
  }

  /** Browser stack context managers lose the active span at the first await. */
  activate<T>(callback: () => T): T {
    return this.api && this.context ? this.api.context.with(this.context, callback) : callback();
  }

  carrier(): TraceCarrier {
    const headers: TraceCarrier = {};
    if (this.context) this.api?.propagation.inject(this.context, headers);
    // Do not forward arbitrary baggage to workers or to the test page.
    const { traceparent, tracestate } = headers;
    return { ...(traceparent ? { traceparent } : {}), ...(tracestate ? { tracestate } : {}) };
  }

  run<T>(name: string, attributes: Attributes, work: (trace: Trace) => Promise<T>): Promise<T> {
    const { api, context } = this;
    if (!api || !context) return work(this);
    return api.trace.getTracer("@lightning-js/lightning").startActiveSpan(
      `lightning.${name}`, { attributes }, context, async span => {
        const child = new Trace(api, api.trace.setSpan(context, span), span);
        try {
          return await work(child);
        } catch (error) {
          child.fail(error instanceof Error ? error : { message: String(error) });
          throw error;
        } finally {
          span.end();
        }
      },
    );
  }

  private fail(error?: TestError) {
    if (!this.span || !this.api) return;
    if (error) this.span.recordException(error);
    this.span.setStatus({ code: this.api.SpanStatusCode.ERROR, ...(error ? { message: error.message } : {}) });
  }

  result(state: string, error?: TestError) {
    this.span?.setAttribute("test.result", state);
    if (state === "fail") this.fail(error);
  }

  file(attributes: Attributes, work: (trace: Trace) => Promise<FileResult>) {
    if (!this.api) return work(this);
    return this.run("file", attributes, async trace => {
      const file = await work(trace);
      trace.result(fileFailed(file) ? "fail" : "pass", file.error);
      return file;
    });
  }

  summary(summary: RunSummary) {
    this.span?.setAttributes({
      "test.files": summary.totalFiles,
      "test.passed": summary.passedTests,
      "test.failed": summary.failedTests,
    });
    this.result(summary.failedFiles ? "fail" : "pass");
  }
}

export const noTrace = new Trace();

export function requireSdk(sdk: unknown): { shutdown(): void | Promise<void> } {
  if (!sdk || typeof sdk !== "object" || !("shutdown" in sdk) || typeof sdk.shutdown !== "function") {
    throw new Error("The OpenTelemetry module must default-export a started SDK with shutdown().");
  }
  return sdk as { shutdown(): void | Promise<void> };
}
