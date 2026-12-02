// Settings overlay (docs/02 §6): full overlay, iOS-style list on the left, content on the right; every
// change applies at once and autosaves. Ctrl/Cmd + , opens it, Esc closes it.
// Sections built so far: Models and keys, Appearance, MCP connections, About.

import { useEffect, useState } from "react";
import { Icon } from "./Icons.tsx";
import { apiFetch, isRecord, readJson } from "../../api.ts";
import { DEFAULT_SELECT, EFFORTS, type ModeKey, settingsStore, useSettings } from "../../live/settings.ts";

type Section = "models" | "appearance" | "mcp" | "about";
const SECTIONS: ReadonlyArray<{ id: Section; label: string }> = [
  { id: "models", label: "Models and keys" },
  { id: "appearance", label: "Appearance" },
  { id: "mcp", label: "MCP connections" },
  { id: "about", label: "About" },
];
const MODE_LABEL: Record<ModeKey, string> = { low: "LOW", std: "STD", deep: "DEEP", raman: "RAMAN" };
/** Selection colours (the red live accent is not offered: it stays reserved for live state). */
const SWATCHES = [DEFAULT_SELECT, "#64D2FF", "#30D158", "#BF5AF2", "#FF9F0A", "#EDEDED"];

export function SettingsOverlay({ live, onClose }: { live: boolean; onClose: () => void }) {
  const s = useSettings();
  const [section, setSection] = useState<Section>("models");

  useEffect(() => {
    if (live) void settingsStore.load();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [live, onClose]);

  const saveText = !live
    ? "Mock-up: open PicoForge from the server to change settings"
    : s.save.state === "saving"
    ? "Saving…"
    : s.save.state === "error"
    ? "Not saved: server unreachable"
    : s.save.at
    ? `Saved ${new Date(s.save.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`
    : "Changes save automatically";

  return (
    <div className="pf-settings-backdrop" data-testid="settings-overlay" role="dialog" aria-modal="true" aria-label="Settings" onClick={onClose}>
      <div className="pf-settings" onClick={(e) => e.stopPropagation()}>
        <nav className="pf-settings-nav" aria-label="Settings sections">
          <div className="micro-label pf-settings-title">Settings</div>
          <ul className="pf-group">
            {SECTIONS.map((x) => (
              <li key={x.id}>
                <button
                  className={`pf-row${section === x.id ? " is-selected" : ""}`}
                  data-testid={`settings-section-${x.id}`}
                  aria-current={section === x.id ? "page" : undefined}
                  onClick={() => setSection(x.id)}
                >
                  <span className="pf-row-text">{x.label}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="readout pf-settings-save" data-testid="settings-save-state" data-state={s.save.state}>{saveText}</div>
        </nav>
        <section className="pf-settings-body">
          <button className="pf-settings-close" data-testid="settings-close" aria-label="Close settings (Esc)" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
          <fieldset disabled={!live} className="pf-settings-fields">
            {section === "models" && <ModelsSection />}
            {section === "appearance" && <AppearanceSection />}
            {section === "mcp" && <McpSection live={live} />}
            {section === "about" && <AboutSection live={live} />}
          </fieldset>
        </section>
      </div>
    </div>
  );
}

function ModelsSection() {
  const s = useSettings();
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(s.apiBaseUrl);
  const [status, setStatus] = useState<{ kind: "idle" | "busy" | "ok" | "fail"; text: string }>({ kind: "idle", text: "" });
  const fastOk = s.models.find((m) => m.id === s.model)?.fast ?? false;

  return (
    <>
      <h2 className="pf-settings-h">Models and keys</h2>
      <div className="micro-label pf-group-label">Anthropic API key</div>
      <div className="pf-group pf-settings-card">
        <div className="pf-settings-line readout" data-testid="settings-key-status">
          {s.hasApiKey ? "A key is saved in ~/PicoForge/secret.env" : "No key saved: in-app runs need one (MCP agents do not)"}
        </div>
        <input
          className="pf-settings-input"
          data-testid="settings-key"
          type="password"
          autoComplete="off"
          placeholder={s.hasApiKey ? "Enter a new key to replace it" : "sk-ant-…"}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          aria-label="API key (write-only)"
        />
        <input
          className="pf-settings-input"
          data-testid="settings-base-url"
          type="url"
          placeholder="Base URL (empty = api.anthropic.com)"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          aria-label="API base URL"
        />
        <div className="pf-settings-actions">
          <button
            className="pf-settings-btn"
            data-testid="settings-key-test"
            disabled={key.trim().length < 10 || status.kind === "busy"}
            onClick={async () => {
              setStatus({ kind: "busy", text: "Testing…" });
              const r = await settingsStore.testKey(key, baseUrl);
              setStatus({ kind: r.ok ? "ok" : "fail", text: r.message });
            }}
          >
            Test
          </button>
          <button
            className="pf-settings-btn is-primary"
            data-testid="settings-key-save"
            disabled={status.kind === "busy" || (key.trim().length < 10 && baseUrl === s.apiBaseUrl)}
            onClick={async () => {
              setStatus({ kind: "busy", text: "Saving…" });
              const ok = await settingsStore.saveKey(key, baseUrl);
              setKey(""); // write-only: the field never shows a saved key
              setStatus({ kind: ok ? "ok" : "fail", text: ok ? "Saved" : "Could not save" });
            }}
          >
            Save key
          </button>
          <span className={`readout pf-settings-msg is-${status.kind}`} data-testid="settings-key-msg">{status.text}</span>
        </div>
      </div>

      <div className="micro-label pf-group-label">Model</div>
      <div className="pf-group pf-settings-card">
        <select
          className="pf-settings-input"
          data-testid="settings-model"
          value={s.model}
          onChange={(e) => settingsStore.update({ model: e.target.value })}
          aria-label="Model"
        >
          {(s.models.length ? s.models : [{ id: s.model, label: s.model, fast: false }]).map((m) => (
            <option key={m.id} value={m.id}>{m.label}</option>
          ))}
        </select>
        <label className="pf-settings-toggle">
          <input
            type="checkbox"
            data-testid="settings-fast"
            checked={s.fastResponses && fastOk}
            disabled={!fastOk}
            onChange={(e) => settingsStore.update({ fastResponses: e.target.checked })}
          />
          <span>Fast responses (premium price){fastOk ? "" : ": not available for this model"}</span>
        </label>
      </div>

      <div className="micro-label pf-group-label">Effort per mode</div>
      <div className="pf-group pf-settings-card">
        {(Object.keys(MODE_LABEL) as ModeKey[]).map((m) => (
          <label key={m} className="pf-settings-row">
            <span className="readout">{MODE_LABEL[m]}</span>
            <select
              className="pf-settings-input is-small"
              data-testid={`settings-effort-${m}`}
              value={s.effortByMode[m]}
              onChange={(e) => {
                const v = EFFORTS.find((x) => x === e.target.value);
                if (v) settingsStore.update({ effort: { [m]: v } });
              }}
            >
              {EFFORTS.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </label>
        ))}
      </div>
    </>
  );
}

function AppearanceSection() {
  const s = useSettings();
  return (
    <>
      <h2 className="pf-settings-h">Appearance</h2>
      <div className="micro-label pf-group-label">Selection colour</div>
      <div className="pf-group pf-settings-card">
        <p className="pf-settings-line">Parts glow in this colour on hover and when selected. Red stays reserved for live runs.</p>
        <div className="pf-swatches" role="radiogroup" aria-label="Selection colour">
          {SWATCHES.map((c) => (
            <button
              key={c}
              role="radio"
              aria-checked={s.selectColor.toLowerCase() === c.toLowerCase()}
              className={`pf-swatch${s.selectColor.toLowerCase() === c.toLowerCase() ? " is-on" : ""}`}
              data-testid={`settings-color-${c.slice(1).toLowerCase()}`}
              style={{ background: c }}
              aria-label={c}
              onClick={() => settingsStore.update({ selectColor: c })}
            />
          ))}
          <input
            type="color"
            className="pf-swatch-custom"
            data-testid="settings-color-custom"
            value={s.selectColor}
            onChange={(e) => settingsStore.update({ selectColor: e.target.value.toUpperCase() })}
            aria-label="Custom selection colour"
          />
        </div>
      </div>
    </>
  );
}

interface ConnectView {
  url: string;
  token: string;
  claudeCode: string;
  networkAccess: boolean;
  bind: { host: string; port: number };
  addresses: Array<{ url: string; scope: string; reachable: boolean; iface?: string }>;
  agentPrompt: string;
  checkedAt: number;
}

function parseConnect(j: unknown): ConnectView | null {
  if (!isRecord(j) || typeof j.url !== "string" || typeof j.token !== "string" || typeof j.claudeCode !== "string") {
    return null;
  }
  const bind = isRecord(j.bind) && typeof j.bind.host === "string" && typeof j.bind.port === "number"
    ? { host: j.bind.host, port: j.bind.port }
    : { host: "127.0.0.1", port: 0 };
  const addresses = Array.isArray(j.addresses)
    ? j.addresses.flatMap((a) =>
      isRecord(a) && typeof a.url === "string" && typeof a.scope === "string" && typeof a.reachable === "boolean"
        ? [{ url: a.url, scope: a.scope, reachable: a.reachable, ...(typeof a.iface === "string" ? { iface: a.iface } : {}) }]
        : []
    )
    : [];
  return {
    url: j.url,
    token: j.token,
    claudeCode: j.claudeCode,
    networkAccess: j.networkAccess === true,
    bind,
    addresses,
    agentPrompt: typeof j.agentPrompt === "string" ? j.agentPrompt : "",
    checkedAt: typeof j.checkedAt === "number" ? j.checkedAt : Date.now(),
  };
}

/** UX-4: where agents can reach this server right now, and a prompt that teaches them PicoForge. */
function McpSection({ live }: { live: boolean }) {
  const [info, setInfo] = useState<ConnectView | null>(null);
  const [reveal, setReveal] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!live) return;
    let alive = true;
    const load = () =>
      void apiFetch("/api/mcp/connect").then(readJson).then((j) => {
        const v = parseConnect(j);
        if (alive && v) setInfo(v);
      }).catch(() => {});
    load();
    // live: a new Wi-Fi address or a restart on another port shows up without reopening Settings
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [live]);
  const mask = (text: string) => (info && !reveal ? text.replaceAll(info.token, "•".repeat(12)) : text);
  const prompt = info ? info.agentPrompt.replaceAll("{TOKEN}", info.token) : "";
  const copy = (what: string, text: string) =>
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(what);
      setTimeout(() => setCopied(null), 1600);
    });
  return (
    <>
      <h2 className="pf-settings-h">MCP connections</h2>
      <p className="pf-settings-line">
        AI agents (Claude Code, Cursor, …) drive PicoForge over MCP; their work shows live here. Keep the
        token private: anyone holding it can run builds on this machine.
      </p>

      <div className="micro-label pf-group-label">Reachable at · live</div>
      <div className="pf-group pf-settings-card" data-testid="mcp-addresses">
        {(info?.addresses ?? []).map((a) => (
          <div key={a.url} className="pf-settings-row" data-testid="mcp-address" data-reachable={a.reachable}>
            <span className="readout">{a.url}</span>
            <span className={`readout ${a.reachable ? "pf-ok" : "pf-muted"}`}>
              {a.scope}{a.iface ? ` · ${a.iface}` : ""} · {a.reachable ? "reachable" : "off"}
            </span>
          </div>
        ))}
        {!info && <div className="pf-settings-line readout">…</div>}
        {info && !info.networkAccess && info.addresses.some((a) => a.scope === "network") && (
          <p className="pf-settings-line pf-muted" data-testid="mcp-network-note">
            Network access is off: the server listens on {info.bind.host} only. To let agents on other
            machines connect, start PicoForge with HOST=0.0.0.0. Then anyone on your network who has the
            token can run builds here.
          </p>
        )}
        {info && <div className="pf-settings-line readout pf-muted">checked {new Date(info.checkedAt).toLocaleTimeString()}</div>}
      </div>

      <div className="micro-label pf-group-label">Claude Code</div>
      <div className="pf-group pf-settings-card">
        <code className="pf-settings-code readout" data-testid="mcp-command">{info ? mask(info.claudeCode) : "…"}</code>
        <div className="pf-settings-actions">
          <button className="pf-settings-btn" data-testid="mcp-reveal" onClick={() => setReveal((r) => !r)}>
            {reveal ? "Hide token" : "Reveal token"}
          </button>
          <button
            className="pf-settings-btn"
            data-testid="mcp-copy"
            disabled={!info}
            onClick={() => info && copy("command", info.claudeCode)}
          >
            {copied === "command" ? "Copied" : "Copy command"}
          </button>
        </div>
      </div>

      <div className="micro-label pf-group-label">Prompt for the agent</div>
      <div className="pf-group pf-settings-card">
        <pre className="pf-settings-code pf-settings-prompt readout" data-testid="mcp-prompt">{info ? mask(prompt) : "…"}</pre>
        <div className="pf-settings-actions">
          <button
            className="pf-settings-btn"
            data-testid="mcp-prompt-copy"
            disabled={!info}
            onClick={() => copy("prompt", prompt)}
          >
            {copied === "prompt" ? "Copied" : "Copy prompt"}
          </button>
        </div>
      </div>
    </>
  );
}

function AboutSection({ live }: { live: boolean }) {
  const [engine, setEngine] = useState<string>("…");
  useEffect(() => {
    if (!live) return;
    void apiFetch("/api/health").then(readJson).then((h) => {
      const e = isRecord(h) && isRecord(h.engine) ? h.engine : null;
      setEngine(e ? `${typeof e.version === "string" ? e.version : "?"} (${typeof e.status === "string" ? e.status : "?"})` : "unknown");
    }).catch(() => setEngine("unreachable"));
  }, [live]);
  return (
    <>
      <h2 className="pf-settings-h">About</h2>
      <div className="pf-group pf-settings-card">
        <div className="pf-settings-row"><span>Engine</span><span className="readout" data-testid="about-engine">{engine}</span></div>
        <div className="pf-settings-row"><span>Geometry kernel</span><span className="readout">PicoGK 2.2.0</span></div>
        <div className="pf-settings-row"><span>MCP</span><span className="readout">Streamable HTTP, stateless</span></div>
      </div>
    </>
  );
}
