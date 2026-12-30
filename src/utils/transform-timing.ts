import { NastiEnvironment, type DevServer } from "@nasti-toolchain/nasti";
import type { ImportDuration } from "../types.ts";

interface TransformTiming {
  durationMs: number;
  modules?: Map<string, number>;
}

const timings = new WeakMap<NastiEnvironment, TransformTiming>();

/**
 * Track Nasti's plugin transform pipeline for one environment. SSR module
 * imports do not go through server.transformRequest, so measure the
 * environment's plugin container directly.
 */
export async function prepareTransformTiming(
  server: DevServer,
  environmentName: string,
): Promise<void> {
  const environment = server.environments[environmentName];
  if (!(environment instanceof NastiEnvironment)) return;
  await environment.init();
  const container = environment.pluginContainer;
  if (!container || timings.has(environment)) return;

  const timing: TransformTiming = { durationMs: 0 };
  let active = 0;
  let started = 0;
  const transform = container.transform.bind(container);
  container.transform = async (code, id, ...rest) => {
    const start = performance.now();
    if (active++ === 0) started = start;
    try {
      return await transform(code, id, ...rest);
    } finally {
      const end = performance.now();
      // A batch of parallel imports blocks the phase for the union of the
      // intervals, but each module still has its own transform duration.
      if (--active === 0) timing.durationMs += end - started;
      timing.modules?.set(id, (timing.modules.get(id) ?? 0) + (end - start));
    }
  };
  timings.set(environment, timing);
}

export function getTransformDuration(
  server: DevServer,
  environmentName: string,
): number {
  const environment = server.environments[environmentName];
  return environment instanceof NastiEnvironment
    ? timings.get(environment)?.durationMs ?? 0
    : 0;
}

export function profileImports(server: DevServer, name: string) {
  const environment = server.environments[name];
  const timing = environment instanceof NastiEnvironment ? timings.get(environment) : undefined;
  const transforms = new Map<string, number>();
  if (timing) timing.modules = transforms;
  return (measurements: [string, number][]): ImportDuration[] => {
    if (timing) delete timing.modules;
    const self = new Map(measurements);
    const graph = server.devtools.getSnapshot().find(env => env.name === name);
    const edges = new Map(graph?.modules.map(mod => [mod.id, mod.imports]));
    // Count a shared dependency only once per entry, including for cyclic graphs.
    // A browser server also sees SDK and test-time requests. Only include
    // modules that the page actually evaluated during collection.
    const ids = name === "client" ? self.keys() : new Set([...self.keys(), ...transforms.keys()]);
    return [...ids].map(id => {
      let totalMs = 0;
      const reachable = new Set([id]);
      for (const dependency of reachable) {
        totalMs += self.get(dependency) ?? 0;
        for (const child of edges.get(dependency) ?? []) {
          if (self.has(child)) reachable.add(child);
        }
      }
      return { id, selfMs: self.get(id) ?? 0, totalMs, transformMs: transforms.get(id) ?? 0 };
    });
  };
}
