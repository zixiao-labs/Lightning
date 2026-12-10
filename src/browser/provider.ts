/**
 * Playwright loader for browser mode.
 *
 * Playwright is an optional peer: try importing `playwright` (full package)
 * then `playwright-core` (BYO browsers). Prefer the user's project version so
 * the driver matches the browser binaries installed by that project.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolve } from "import-meta-resolve";
import type { BrowserName } from "../types.ts";

export interface BrowserAction {
  method: string;
  selector: string;
  value?: string;
}

export interface PlaywrightLocator {
  click(): Promise<void>;
  dblclick(): Promise<void>;
  hover(): Promise<void>;
  fill(value: string): Promise<void>;
  pressSequentially(value: string): Promise<void>;
  press(value: string): Promise<void>;
  selectOption(value: string): Promise<unknown>;
  focus(): Promise<void>;
  evaluate(fn: (el: HTMLElement) => void): Promise<void>;
}

/** Structural slice of Playwright's API — enough to launch and drive pages. */
export interface PlaywrightPage {
  goto(url: string): Promise<unknown>;
  close(): Promise<void>;
  exposeBinding(name: string, callback: (source: unknown, action: BrowserAction) => Promise<void>): Promise<void>;
  locator(selector: string): PlaywrightLocator;
  mouse: { move(x: number, y: number): Promise<void> };
  coverage: {
    startJSCoverage(options: { resetOnNavigation: boolean }): Promise<void>;
    stopJSCoverage(): Promise<Array<{
      url: string;
      source?: string;
      functions: import("../types.ts").V8CoverageFunction[];
    }>>;
  };
  on(event: "console", listener: (message: PlaywrightConsoleMessage) => void): void;
  on(event: "pageerror", listener: (error: Error) => void): void;
  on(event: "crash", listener: () => void): void;
  on(event: "close", listener: () => void): void;
}

export interface PlaywrightConsoleMessage {
  type(): string;
  text(): string;
}

export interface PlaywrightContext {
  newPage(): Promise<PlaywrightPage>;
  tracing: {
    start(options: { screenshots: boolean; snapshots: boolean }): Promise<void>;
    startChunk(options: { title: string }): Promise<void>;
    stopChunk(options?: { path: string }): Promise<void>;
  };
  close(): Promise<void>;
}

export interface PlaywrightBrowser {
  newContext(options?: { viewport: { width: number; height: number } }): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserType {
  launch(options: { headless: boolean }): Promise<PlaywrightBrowser>;
}

export type PlaywrightModule = Record<BrowserName, PlaywrightBrowserType>;

const PLAYWRIGHT_PACKAGES = ["playwright", "playwright-core"];

export async function loadPlaywrightModule(root: string): Promise<PlaywrightModule> {
  const failures: string[] = [];

  const parent = pathToFileURL(path.join(root, "package.json")).href;
  for (const pkg of PLAYWRIGHT_PACKAGES) {
    try {
      return (await import(resolve(pkg, parent))) as PlaywrightModule;
    } catch (error) {
      failures.push(`${pkg} (from ${root}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const pkg of PLAYWRIGHT_PACKAGES) {
    try {
      return (await import(pkg)) as PlaywrightModule;
    } catch (error) {
      failures.push(`${pkg}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  throw new Error(
    "Browser mode requires Playwright, which is an optional peer dependency.\n" +
      "Install it in your project:\n" +
      "  pnpm add -D playwright\n" +
      "  npx playwright install chromium\n" +
      "(playwright-core also works when browsers are already installed.)\n\n" +
      `Resolution attempts:\n  ${failures.join("\n  ")}`,
  );
}
