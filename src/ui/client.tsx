import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Badge, Button, Select, type SelectProps } from "@zixiao-labs/ui-kits-react";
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
const symbol = { fail: "×", pass: "✓", skip: "–", todo: "○", queued: "·" };
const authorization = `Bearer ${location.hash.slice(1)}`;
const systemDark = matchMedia("(prefers-color-scheme: dark)");

function ChoiceSelect<T extends string>({
  choices, value, onChange, labelFor = String, ...labels
}: Pick<SelectProps, "label" | "aria-label"> & {
  choices: readonly T[];
  value: NoInfer<T>;
  onChange(value: NoInfer<T>): void;
  labelFor?(value: NoInfer<T>): string;
}) {
  return <Select
    {...labels}
    items={choices.map((id) => ({ id, label: labelFor(id) }))}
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

function Status({ state }: { state: FileView["state"] }) {
  return <span className={`status status-${state}`} title={labels[state]} aria-label={labels[state]}>{symbol[state]}</span>;
}

function Failure({ error }: { error: { message: string; stack?: string } }) {
  return <pre className="failure">{error.stack?.includes(error.message) ? error.stack : [error.message, error.stack].filter(Boolean).join("\n")}</pre>;
}

function FileDetails({ file, rerun, disabled }: { file: FileView; rerun(): void; disabled: boolean }) {
  const tags = [file.project, file.instance].filter(Boolean);
  return (
    <section className="detail" aria-labelledby="file-heading">
      <div className="detail-header">
        <div>
          <div className="eyebrow">TEST FILE {tags.length ? ` / ${tags.join(" / ")}` : ""}</div>
          <h2 id="file-heading">{file.path}</h2>
          <span className="file-summary"><Status state={file.state} />{labels[file.state]} <span>·</span> {milliseconds(file.durationMs)}</span>
        </div>
        <Button variant="outline" size="sm" onClick={rerun} disabled={disabled}>Rerun file</Button>
      </div>
      {file.trace && <details className="trace">
        <summary>Playwright trace</summary><p>Open the recorded file with <code>playwright show-trace</code>.</p><pre>{file.trace}</pre>
      </details>}
      {file.durationBreakdown && file.durationMs > 0 && <details className="attempts">
        <summary>Timing breakdown</summary>
        <dl className="timings">
          {Object.entries(file.durationBreakdown).map(([phase, value]) => (
            <div key={phase}><dt>{phase.slice(0, -2)}</dt><dd>{milliseconds(value)}</dd></div>
          ))}
        </dl>
      </details>}
      {file.errors.map((error, i) => <Failure key={i} error={error} />)}
      <div className="test-heading"><h3>Test cases</h3><span>{file.tests.length}</span></div>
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
            {attempts.length > 1 && <details className="attempts">
              <summary>Attempt history</summary>
              {attempts.map((attempt) => <div className="attempt" key={attempt.retryIndex}>
                <span className="file-summary"><Status state={attempt.state} />Attempt {attempt.retryIndex + 1} <span>·</span> {milliseconds(attempt.durationMs)}</span>
                {attempt.error && <Failure error={attempt.error} />}
              </div>)}
            </details>}
          </li>;
        })}
      </ul>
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
      <div className="brand">
        <img src="/assets/lightning.svg" alt="" width="36" height="36" />
        <div><strong>Lightning</strong><span>TEST UI</span></div>
      </div>
      <div className="appearance">
        <ChoiceSelect label="Style" choices={styles} value={style} onChange={setStyle} />
        <ChoiceSelect label="Palette" choices={presets} value={preset} onChange={setPreset}
          labelFor={(id) => id === "native" ? "Style default" : palettes[id].name} />
        <ChoiceSelect label="Mode" choices={modes} value={mode} onChange={setMode} />
      </div>
    </header>
    <main>
      <section className="overview" aria-label="Watch overview">
        <div className="overview-top">
          <div>
            <div className="eyebrow"><span className="live-dot" data-connected={!connection}></span> WATCH SESSION</div>
            <h1>{view?.title ?? "Test results"}</h1>
            <div className="overview-status" role="status">{connection || (view?.running
              ? `Running · ${view.completed} / ${view.scheduled} files finished`
              : `Watching for changes${summary ? ` · last run ${milliseconds(summary.durationMs)}` : ""}`)}</div>
          </div>
          <div className="actions">
            <Button onClick={() => void rerun("all")} disabled={disabled}>Rerun all</Button>
            <Button variant="tonal" onClick={() => void rerun("failed")} disabled={disabled || !summary?.failedFiles}>Rerun failed</Button>
            <Button variant="outline" onClick={() => void rerun("snapshots")} disabled={disabled}>Update snapshots</Button>
          </div>
        </div>
        {view?.running && <progress value={view.completed} max={view.scheduled || 1} aria-label="Files completed" />}
        <div className="metrics">
          {[
            ["Files", view?.files.length, "neutral"],
            ["Failed files", summary?.failedFiles, "fail"],
            ["Passed", summary?.passedTests, "pass"],
            ["Failed", summary?.failedTests, "fail"],
            ["Skipped", summary?.skippedTests, "neutral"],
            ["Todo", summary?.todoTests, "neutral"],
          ].map(([label, value, tone]) => <div key={label} data-tone={tone}><strong>{value ?? "—"}</strong><span>{label}</span></div>)}
        </div>
        {action && <p className="action-message" role="status">{action}</p>}
        {view?.errors.map((message, i) => <Failure key={i} error={{ message }} />)}
      </section>
      <div className="workspace">
        <aside className="explorer" aria-labelledby="explorer-heading">
          <div className="explorer-header"><h2 id="explorer-heading">Files</h2><Badge>{files.length}</Badge></div>
          <div className="filters">
            <input type="search" aria-label="Filter files or tests" placeholder="Filter files or tests…" value={query} onChange={(e) => setQuery(e.target.value)} />
            <ChoiceSelect aria-label="Filter by status" choices={statuses} value={status} onChange={setStatus}
              labelFor={(id) => labels[id]} />
          </div>
          <ul className="files">
            {files.map((item) => <li key={fileKey(item)}>
              <button onClick={() => select(fileKey(item))} aria-current={item === file ? "true" : undefined}>
                <Status state={item.state} />
                <span><strong>{item.path}</strong><small>{[item.project, item.instance].filter(Boolean).join(" · ")}</small></span>
                <span className="time">{item.state === "queued" ? "—" : milliseconds(item.durationMs)}</span>
              </button>
            </li>)}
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
