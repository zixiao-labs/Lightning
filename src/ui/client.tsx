import { useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowRotateRight, Camera, ChartColumn, CircleCheckFill, CircleDashed, CircleMinusFill,
  CircleXmarkFill, Clock, FileCode, ListUl, Palette, Stopwatch, TriangleRightFill,
} from "@gravity-ui/icons";
import { Badge, Button, Disclosure, ProgressBar, SearchField, Select, type SelectProps } from "@zixiao-labs/ui-kits-react";
import { createTheme, themePresets, zixiaoDarkColors } from "@zixiao-labs/ui-kits-react/theme";
import type { FileView, WatchView } from "./protocol.ts";

const styles = ["clean", "endfield", "hepo", "hepo-interior", "minimal", "soft", "brutalist"] as const;
const modes = ["system", "light", "dark"] as const;
const palettes = {
  ...themePresets,
  zixiaoDark: { ...themePresets.zixiao, name: "紫霄 · 优化深色", darkColors: zixiaoDarkColors },
};
const presets = ["native", ...Object.keys(palettes) as (keyof typeof palettes)[]] as const;
const statuses = ["all", "fail", "pass", "skip", "todo", "queued"] as const;
const labels = { all: "All states", fail: "Failed", pass: "Passed", skip: "Skipped", todo: "Todo", queued: "Pending" };
const statusIcons = { fail: CircleXmarkFill, pass: CircleCheckFill, skip: CircleMinusFill, todo: CircleDashed, queued: Clock };
const authorization = `Bearer ${location.hash.slice(1)}`;
const systemDark = matchMedia("(prefers-color-scheme: dark)");

function ChoiceSelect<T extends string>({
  choices, value, onChange, labelFor = String, iconFor, ...labels
}: Pick<SelectProps, "label" | "aria-label"> & {
  choices: readonly T[];
  value: NoInfer<T>;
  onChange(value: NoInfer<T>): void;
  labelFor?(value: NoInfer<T>): string;
  iconFor?(value: NoInfer<T>): ReactNode;
}) {
  return <Select
    {...labels}
    items={choices.map((id) => ({ id, label: labelFor(id), icon: iconFor?.(id) }))}
    value={value}
    onChange={(id) => {
      const choice = choices.find((item) => item === id);
      if (choice !== undefined) onChange(choice);
    }}
  />;
}

function usePreference<T extends string>(name: string, choices: readonly T[]) {
  const key = `lightning-ui-${name}`;
  // Each CLI launch has a new loopback port. Only preferences (not credentials)
  // travel across reloads on the same session's origin.
  const [value, set] = useState<T>(() => {
    try { return choices.find((item) => item === localStorage.getItem(key)) ?? choices[0]!; }
    catch { return choices[0]!; }
  });
  return [value, (next: T) => {
    set(next);
    try { localStorage.setItem(key, next); } catch { /* The current tab still keeps its preference. */ }
  }] as const;
}

function useWatchView() {
  const [view, setView] = useState<WatchView>();
  const [connection, setConnection] = useState("Connecting…");
  useEffect(() => {
    const controller = new AbortController();
    let etag: string | null = null;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await fetch("/api/state", {
          headers: { Authorization: authorization, ...(etag ? { "If-None-Match": etag } : {}) },
          signal: controller.signal,
        });
        if (response.status === 403) {
          setConnection("Open the full Test UI URL printed by Lightning, then reload the page to connect.");
          return;
        }
        if (response.status !== 304) {
          if (!response.ok) throw new Error("Failed to read test state");
          setView(await response.json() as WatchView);
          etag = response.headers.get("ETag");
        }
        setConnection("");
      } catch {
        if (!controller.signal.aborted) setConnection("Disconnected. Reconnecting…");
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 500);
    }
    void poll();
    return () => { clearTimeout(timer); controller.abort(); };
  }, []);
  return { view, connection };
}

function fileKey(file: FileView) { return `${file.target}/${file.instance ?? ""}`; }
function milliseconds(value: number) { return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`; }

function Status({ state, decorative = false }: { state: FileView["state"]; decorative?: boolean }) {
  const Icon = statusIcons[state];
  return <Icon className={`status status-${state}`} role="img" aria-label={labels[state]} aria-hidden={decorative} />;
}

function TestSummary({ summary }: { summary: WatchView["summary"] }) {
  const counts = [
    ["pass", summary.passedTests],
    ["fail", summary.failedTests],
    ["skip", summary.skippedTests],
    ["todo", summary.todoTests],
  ] as const;
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  return (
    <div className="results">
      <div>
        <h2>{total} {total === 1 ? "test" : "tests"}</h2>
        {summary.failedFiles > 0 && <span className="outcome status-fail">
          <Status state="fail" decorative />{summary.failedFiles} {summary.failedFiles === 1 ? "file" : "files"} failed
        </span>}
      </div>
      <div className="result-track" aria-hidden="true">
        {counts.map(([state, count]) => count > 0 &&
          <span key={state} className={`status-${state}`} style={{ flex: count }} />)}
      </div>
      <ul className="result-counts">
        {counts.map(([state, count]) => (
          <li key={state}><Status state={state} decorative /><strong>{count}</strong> {labels[state]}</li>
        ))}
      </ul>
    </div>
  );
}

function Failure({ error }: { error: { message: string; stack?: string } }) {
  // Keep the error type and multiline assertion visible, without repeating them in the trace.
  const stack = error.stack ?? "";
  const message = error.message || stack.split(/\r?\n/, 1)[0]!;
  const prefix = stack.match(/^[^:\r\n]+: /)?.[0] ?? "";
  const header = [prefix + message, message].find((text) =>
    stack === text || stack.startsWith(`${text}\n`) || stack.startsWith(`${text}\r\n`));
  const trace = stack.slice(header?.length ?? 0).replace(/^\r?\n/, "").trimEnd();
  return (
    <div className="failure">
      <pre>{header ?? message}</pre>
      {trace && <Disclosure title="Stack trace"><pre>{trace}</pre></Disclosure>}
    </div>
  );
}

function FileDetails({ file, rerun, disabled }: { file: FileView; rerun(): void; disabled: boolean }) {
  const tags = [file.project, file.instance].filter(Boolean);
  return (
    <section className="detail" aria-labelledby="file-heading">
      <div className="detail-header">
        <div>
          {tags.length > 0 && <div className="file-context">{tags.join(" / ")}</div>}
          <h2 id="file-heading">{file.path}</h2>
          <div className="file-summary">
            <span className={`outcome status-${file.state}`}><Status state={file.state} decorative />{labels[file.state]}</span>
            {file.state !== "queued" && <span className="time">{milliseconds(file.durationMs)}</span>}
          </div>
        </div>
        <Button variant="outline" size="sm" onClick={rerun} disabled={disabled}><ArrowRotateRight aria-hidden />Rerun file</Button>
      </div>
      {file.trace && <Disclosure title="Playwright trace">
        <p>Open the recorded file with <code>playwright show-trace</code>.</p><pre>{file.trace}</pre>
      </Disclosure>}
      {file.errors.map((error, i) => <Failure key={i} error={error} />)}
      <div className="test-heading"><h3>Test cases</h3><Badge>{file.tests.length}</Badge></div>
      {file.tests.length === 0 && <p className="empty-tests">No test case results for this file.</p>}
      <ul className="tests">
        {file.tests.map((test, i) => {
          const attempts = test.attempts ?? [];
          const name = test.fullName.split(" > ");
          return <li key={i}>
            <div className="test-row">
              <Status state={test.state} />
              <div className="test-name">
                {name.length > 1 && <span className="test-suite">{name.slice(0, -1).join(" / ")}</span>}
                {name.at(-1)}
              </div>
              {attempts.length > 1 && <Badge tone="accent">{attempts.length} attempts</Badge>}
              <span className="time">{milliseconds(test.durationMs)}</span>
            </div>
            {test.error && <Failure error={test.error} />}
            {attempts.length > 1 && <Disclosure title="Attempt history">
              {attempts.map((attempt) => <div className="attempt" key={attempt.retryIndex}>
                <span className="file-summary"><Status state={attempt.state} />Attempt {attempt.retryIndex + 1} <span>·</span> {milliseconds(attempt.durationMs)}</span>
                {attempt.error && <Failure error={attempt.error} />}
              </div>)}
            </Disclosure>}
          </li>;
        })}
      </ul>
      {file.durationBreakdown && file.durationMs > 0 && <Disclosure title={<><ChartColumn aria-hidden />Timing breakdown</>}>
        <dl className="timings">
          {Object.entries(file.durationBreakdown).map(([phase, value]) => (
            <div key={phase}><dt>{phase.slice(0, -2)}</dt><dd>{milliseconds(value)}</dd></div>
          ))}
        </dl>
        {file.importDurations && file.importDurations.length > 0 && <div className="module-timings">
          <table>
            <caption>Slowest imports (ms)</caption>
            <thead><tr><th>Module</th><th>Self</th><th>Total</th><th>Transform</th></tr></thead>
            <tbody>{file.importDurations.map(row => (
              <tr key={row.id}>
                <th scope="row"><code>{row.id}</code></th>
                <td>{row.selfMs.toFixed(2)}</td><td>{row.totalMs.toFixed(2)}</td><td>{row.transformMs.toFixed(2)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>}
      </Disclosure>}
    </section>
  );
}

function App() {
  const { view, connection } = useWatchView();
  const [style, setStyle] = usePreference("style", styles);
  const [mode, setMode] = usePreference("mode", modes);
  const [preset, setPreset] = usePreference("palette", presets);
  const [prefersDark, setPrefersDark] = useState(systemDark.matches);
  const [status, setStatus] = useState<(typeof statuses)[number]>("all");
  const [query, setQuery] = useState("");
  const [key, select] = useState("");
  const [action, setAction] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const dark = mode === "dark" || (mode === "system" && prefersDark);
  useEffect(() => {
    const listener = (event: MediaQueryListEvent) => setPrefersDark(event.matches);
    systemDark.addEventListener("change", listener);
    return () => systemDark.removeEventListener("change", listener);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.zxStyle = style;
    document.documentElement.dataset.zxColorMode = dark ? "dark" : "light";
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
    const palette = preset === "native" ? {} : createTheme(palettes[preset], dark);
    // Presets change colors without replacing the chosen style's native shape.
    const tokens = Object.entries(palette).filter(([key]) => !key.startsWith("--zx-radius"));
    for (const [key, value] of tokens) document.documentElement.style.setProperty(key, value);
    return () => { for (const [key] of tokens) document.documentElement.style.removeProperty(key); };
  }, [style, dark, preset]);

  const needle = query.trim().toLowerCase();
  const files = (view?.files ?? []).filter((file) =>
    (status === "all" || file.state === status)
    && [file.path, file.project, file.instance, ...file.tests.map(({ fullName }) => fullName)]
      .some((part) => part?.toLowerCase().includes(needle)));
  const file = files.find((item) => fileKey(item) === key) ?? files[0];
  const summary = view?.summary;
  const disabled = !!connection || !view || submitting || view.running;

  async function rerun(route: string) {
    if (route === "snapshots" && !window.confirm("Update snapshots for the tests in the current run scope? This writes snapshot files.")) return;
    setSubmitting(true);
    setAction("");
    try {
      const response = await fetch(`/api/run/${route}`, { method: "POST", headers: { Authorization: authorization } });
      setAction(response.ok ? "Rerun requested." : "Could not schedule a rerun.");
    } catch { setAction("Could not connect to Lightning."); }
    finally { setSubmitting(false); }
  }

  return <>
    <header className="masthead">
      <div className="toolbar">
        <div className="brand">
          <img src="/assets/lightning.svg" alt="" width="34" height="34" />
          <strong>Lightning</strong><span>Test UI</span>
        </div>
        <div className="appearance">
          <ChoiceSelect label="Style" choices={styles} value={style} onChange={setStyle} />
          <ChoiceSelect label="Palette" choices={presets} value={preset} onChange={setPreset}
            labelFor={(id) => id === "native" ? "Style default" : palettes[id].name}
            iconFor={(id) => {
              if (id === "native") return <Palette aria-hidden />;
              const palette = palettes[id];
              const colors = dark && "darkColors" in palette ? palette.darkColors : palette;
              return <span className="swatch" style={{ background: `linear-gradient(110deg, ${colors.primary} 55%, ${colors.secondary} 55%)` }} />;
            }} />
          <ChoiceSelect label="Mode" choices={modes} value={mode} onChange={setMode} />
        </div>
      </div>
    </header>
    <main>
      <section className="overview" aria-label="Watch overview">
        <div className="overview-top">
          <div>
            <div className="session">
              <h1>{view?.title ?? "Test results"}</h1>
              <div className="overview-status" role="status">
                <span className="live-dot" data-connected={!connection} />
                {connection || (view?.running ? "Running" : "Watching for changes")}
              </div>
            </div>
            {view && <div className="run-meta">
              <span><FileCode aria-hidden />{view.files.length} {view.files.length === 1 ? "file" : "files"} · {view.summary.failedFiles} failed</span>
              <span><Stopwatch aria-hidden />Last run {milliseconds(view.summary.durationMs)}</span>
            </div>}
          </div>
          <div className="actions">
            <Button onClick={() => void rerun("all")} disabled={disabled}><TriangleRightFill aria-hidden />Rerun all</Button>
            <Button variant="tonal" onClick={() => void rerun("failed")} disabled={disabled || !summary?.failedFiles}><ArrowRotateRight aria-hidden />Rerun failed</Button>
            <Button variant="outline" onClick={() => void rerun("snapshots")} disabled={disabled}><Camera aria-hidden />Update snapshots</Button>
          </div>
        </div>
        {view?.running && <ProgressBar label="Files completed" value={view.completed} maxValue={view.scheduled || 1}
          valueLabel={`${view.completed} / ${view.scheduled}`} />}
        {summary && <TestSummary summary={summary} />}
        {action && <p className="action-message" role="status">{action}</p>}
        {view?.errors.map((message, i) => <Failure key={i} error={{ message }} />)}
      </section>
      <div className="workspace">
        <aside className="explorer" aria-labelledby="explorer-heading">
          <div className="explorer-header">
            <h2 id="explorer-heading">Test files</h2><Badge>{files.length}</Badge>
            <ChoiceSelect aria-label="Filter by status" choices={statuses} value={status} onChange={setStatus}
              labelFor={(id) => labels[id]} iconFor={(id) => id === "all" ? <ListUl aria-hidden /> : <Status state={id} decorative />} />
          </div>
          <SearchField aria-label="Filter files or tests" placeholder="Filter files or tests…" clearLabel="Clear search"
            value={query} onChange={setQuery} />
          <ul className="files">
            {files.map((item) => {
              const filenameStart = item.path.lastIndexOf("/") + 1;
              const context = [item.path.slice(0, filenameStart), item.project, item.instance].filter(Boolean);
              return <li key={fileKey(item)}>
                <button onClick={() => select(fileKey(item))} aria-current={item === file ? "true" : undefined}>
                  <Status state={item.state} />
                  <span>
                    <strong>{item.path.slice(filenameStart)}</strong>
                    {context.length > 0 && <small>{context.join(" · ")}</small>}
                  </span>
                  <span className="time">{item.state === "queued" ? "—" : milliseconds(item.durationMs)}</span>
                </button>
              </li>;
            })}
          </ul>
        </aside>
        {file ? <FileDetails key={fileKey(file)} file={file} rerun={() => void rerun(`file/${file.target}`)} disabled={disabled} />
          : <section className="empty"><h2>{view?.files.length ? "No matching files" : "No results yet"}</h2>
            <p>{view?.files.length ? "Change your search or select a different status." : "Test files appear here once Lightning discovers them."}</p></section>}
      </div>
    </main>
  </>;
}

createRoot(document.getElementById("app")!).render(<App />);
