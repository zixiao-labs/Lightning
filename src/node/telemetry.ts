import { pathToFileURL } from "node:url";
import { noTrace, requireSdk, Trace, type TraceCarrier } from "../runtime/trace.ts";

/** One SDK lifetime per coordinator session (including watch) or isolated worker. */
export async function withTelemetry<T>(
  sdkPath: string | undefined,
  work: (trace: Trace) => Promise<T>,
  carrier?: TraceCarrier,
): Promise<T> {
  if (!sdkPath) return work(noTrace);
  const api = await import("@opentelemetry/api").catch(cause => {
    throw new Error("OpenTelemetry requires the optional peer @opentelemetry/api.", { cause });
  });
  const sdk = requireSdk((await import(pathToFileURL(sdkPath).href)).default);
  try {
    const { TRACEPARENT, TRACESTATE } = process.env;
    return await work(Trace.from(api, carrier ?? {
      ...(TRACEPARENT ? { traceparent: TRACEPARENT } : {}),
      ...(TRACESTATE ? { tracestate: TRACESTATE } : {}),
    }));
  } finally {
    await sdk.shutdown();
  }
}
