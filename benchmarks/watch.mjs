import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export function startWatch(runner, args, cwd, env) {
  const child = spawn(process.execPath, args, { cwd, env });
  let log = "";
  const record = (chunk) => { log = (log + chunk).slice(-4000); };
  const exited = new Promise((resolve) => child.once("close", resolve));
  child.on("error", record);
  child.stdout.on("data", record);
  child.stderr.on("data", record);

  return {
    async nextReport(output) {
      const deadline = performance.now() + 30_000;
      while (child.exitCode === null && child.signalCode === null && performance.now() < deadline) {
        if (existsSync(output)) {
          try {
            return JSON.parse(readFileSync(output, "utf8"));
          } catch (error) {
            // A runner may still be writing the report.
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        await delay(5);
      }
      throw new Error(`${runner} watch exited or timed out waiting for a report:\n${log}`);
    },
    async stop() {
      child.kill();
      const timeout = setTimeout(() => child.kill("SIGKILL"), 3000);
      try {
        await exited;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
