// Rail panels (docs/02 §1): Runs and Agents take the explorer slot when chosen in the rail.

import type { RunRowView } from "./view.ts";

const STATE_DOT: Record<string, string> = { done: "pf-ok", failed: "pf-fail", cancelled: "pf-muted" };

export function RunsPanel(
  { runs, overlay, viewing, onOpen }: {
    runs: RunRowView[];
    overlay: boolean;
    /** The run whose part is on screen when it is not the latest. */
    viewing?: string | null;
    /** Show a finished run's part in the viewport. */
    onOpen?: (runId: string) => void;
  },
) {
  return (
    <aside className={`pf-explorer${overlay ? " is-overlay" : ""}`} data-testid="runs-panel" aria-label="Runs">
      <div className="pf-wordmark" aria-label="PicoForge">PICOFORGE</div>
      <div className="micro-label pf-group-label">Runs · this project</div>
      <ul className="pf-group">
        {runs.length === 0 && <li className="pf-empty" data-testid="runs-empty">No runs yet</li>}
        {runs.map((r) => (
          <li key={r.id}>
            <button
              className={`pf-run-row pf-run-btn${viewing === r.id ? " is-picked" : ""}`}
              data-testid={`run-row-${r.id}`}
              data-state={r.state}
              disabled={r.state !== "done" || !onOpen}
              title={r.state === "done" ? "Show this run's part" : "Only finished runs have a part"}
              onClick={() => onOpen?.(r.id)}
            >
              <span className={`pf-run-dot ${STATE_DOT[r.state] ?? "pf-live"}`}>●</span>
              <span className="pf-run-main">
                <span className="readout">{r.short} · {r.state}{r.error ? ` · ${r.error}` : ""}</span>
                <span className="readout pf-muted">{r.when}{r.took ? ` · ${r.took}` : ""} · {r.origin}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </aside>
  );
}

/** Saved design versions of this project (every validated build): open one to compare. */
export function DesignsPanel(
  { designs, overlay, viewing, onOpen, onLatest }: {
    designs: RunRowView[];
    overlay: boolean;
    viewing: string | null;
    onOpen: (runId: string) => void;
    onLatest: () => void;
  },
) {
  return (
    <aside className={`pf-explorer${overlay ? " is-overlay" : ""}`} data-testid="designs-panel" aria-label="Designs">
      <div className="pf-wordmark" aria-label="PicoForge">PICOFORGE</div>
      <div className="micro-label pf-group-label">Design versions · this project</div>
      <ul className="pf-group">
        {designs.length === 0 && <li className="pf-empty" data-testid="designs-empty">No saved versions yet</li>}
        {designs.map((d, i) => {
          const latest = i === 0;
          const on = viewing ? viewing === d.id : latest;
          return (
            <li key={d.id}>
              <button
                className={`pf-run-row pf-run-btn${on ? " is-picked" : ""}`}
                data-testid={`design-row-${d.id}`}
                aria-pressed={on}
                onClick={() => (latest ? onLatest() : onOpen(d.id))}
              >
                <span className="pf-run-dot pf-ok">●</span>
                <span className="pf-run-main">
                  <span className="readout">v{designs.length - i}{latest ? " · latest" : ""} · {d.short}</span>
                  <span className="readout pf-muted">{d.when}{d.took ? ` · ${d.took}` : ""} · {d.origin}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}

export function AgentsPanel({ agents, overlay }: { agents: string[]; overlay: boolean }) {
  return (
    <aside className={`pf-explorer${overlay ? " is-overlay" : ""}`} data-testid="agents-panel" aria-label="Agents">
      <div className="pf-wordmark" aria-label="PicoForge">PICOFORGE</div>
      <div className="micro-label pf-group-label">Agents · this session</div>
      <ul className="pf-group">
        {agents.length === 0 && (
          <li className="pf-empty" data-testid="agents-empty">
            No agent yet. Settings → MCP connections has the command for Claude Code.
          </li>
        )}
        {agents.map((a) => (
          <li key={a} className="pf-run-row" data-testid={`agent-row-${a}`}>
            <span className="pf-run-dot pf-ok">●</span>
            <span className="pf-run-main">
              <span className="readout">{a.replace(/^mcp:/, "")}</span>
              <span className="readout pf-muted">MCP · Streamable HTTP</span>
            </span>
          </li>
        ))}
      </ul>
    </aside>
  );
}
