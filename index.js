"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-water-watch — local leak and freeze intelligence. It watches leak
// sensors and the hub weather, confirms a leak for a short time, closes the
// selected water valve(s), and warns on pipe-freeze and cold-room risk. A
// closed valve is never reopened automatically.

const STATUS_ID = "doimus-water-watch";
const WEATHER_ID = "weather-core";
const FORECAST_ID = "weather-core-forecast-1";
const DATA_FILE = "doimus-water-watch.json";
// A report that contradicts a command issued this recently is a stale
// in-flight echo, not a hand switch: ignore it instead of pausing.
const COMMAND_GRACE_MS = 15 * 1000;

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "leak_active", label: "Leaks" },
        { type: "value", key: "valves_closed", label: "Valves closed" },
        { type: "value", key: "freeze_risk", label: "Freeze risk" },
        { type: "value", key: "outside_temp", label: "Outside", unit: "°C" },
        { type: "value", key: "details", label: "Sensors and valves", format: "long_text" },
      ],
    },
  ],
};

let state = null;
let clockOverride = null;

function nowMs() {
  return clockOverride ? clockOverride() : Date.now();
}

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Water Watch] ${message}`);
  }
}

function notify(current, body) {
  if (!current || !current.cfg.notify) return;
  if (typeof current.api.notify !== "function") return;
  current.api.notify("Water Watch", body, { deviceId: STATUS_ID });
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function readEnabled() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return typeof saved.enabled === "boolean" ? saved.enabled : true;
  } catch {
    return true;
  }
}

function writeEnabled(enabled) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the master switch: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function truthyOn(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const valves = Array.isArray(cfg.valves)
    ? [...new Set(cfg.valves.map((v) => String(v).trim()).filter(Boolean))]
    : [];
  return {
    autoShutoff: cfg.auto_shutoff !== false,
    valves,
    confirmMs: clamp(num(cfg.confirm_seconds, 30), 0, 600) * 1000,
    freezeC: clamp(num(cfg.freeze_outdoor_c, 2), -20, 20),
    indoorFrostC: clamp(num(cfg.indoor_frost_c, 5), -10, 20),
    overrideMs: clamp(num(cfg.override_minutes, 30), 0, 480) * 60000,
    notify: cfg.notify !== false,
    intervalMs: clamp(num(cfg.interval_seconds, 60), 15, 3600) * 1000,
  };
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], state: {}, virtual: false };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) entry.virtual = Boolean(device.metadata.virtual);
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    for (const [key, value] of Object.entries(device.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function labelFor(entry) {
  return (entry && (entry.name || entry.id)) || "";
}

function isLeakSensor(entry) {
  return Boolean(entry) && !entry.virtual && entry.id !== STATUS_ID &&
    (entry.capabilities.includes("leak") || entry.state.leak !== undefined);
}

function isValve(entry) {
  return Boolean(entry) && !entry.virtual && entry.id !== STATUS_ID &&
    entry.type === "valve" && entry.capabilities.includes("on");
}

function valveCandidates(current) {
  return [...current.mirror.values()]
    .filter(isValve)
    .map((entry) => ({
      value: entry.id,
      label: [entry.room, labelFor(entry)].filter(Boolean).join(" · "),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function evaluate(current) {
  if (!current || current.stopped) return;
  const now = Number(current.now());
  const cfg = current.cfg;

  const leakSensors = [...current.mirror.values()].filter(isLeakSensor);
  const statuses = [];
  const confirmed = [];
  for (const entry of leakSensors) {
    const active = truthyOn(entry.state.leak);
    if (!active) {
      current.leakSince.delete(entry.id);
      statuses.push({ entry, state: "dry", text: "dry" });
      continue;
    }
    if (!current.leakSince.has(entry.id)) current.leakSince.set(entry.id, now);
    const elapsed = now - current.leakSince.get(entry.id);
    if (elapsed >= cfg.confirmMs) {
      confirmed.push(entry);
      statuses.push({ entry, state: "leak", text: `LEAK (${Math.round(elapsed / 1000)} s)` });
    } else {
      statuses.push({ entry, state: "confirming", text: `water detected — confirming` });
    }
  }

  const configuredValves = cfg.valves.map((id) => current.mirror.get(id)).filter(Boolean);
  let closedNow = "";
  if (current.enabled && cfg.autoShutoff && confirmed.length && configuredValves.length) {
    const names = [];
    for (const valve of configuredValves) {
      if (!isValve(valve)) continue;
      if (current.overrides.get(valve.id) > now) continue;
      if (!truthyOn(valve.state.on)) {
        current.closedByUs.add(valve.id);
        continue;
      }
      const issued = current.lastIssued.get(valve.id);
      if (issued && issued.value === false && now >= issued.at &&
          now - issued.at < COMMAND_GRACE_MS) continue;
      current.api.setDeviceValue(valve.id, "on", false);
      valve.state.on = false;
      current.lastIssued.set(valve.id, { value: false, at: now });
      current.closedByUs.add(valve.id);
      if (!issued || issued.value !== false) names.push(labelFor(valve));
      log("warn", `${labelFor(valve)}: closed on a confirmed leak from ${confirmed.map(labelFor).join(", ")}`);
    }
    if (names.length) closedNow = `Leak detected — closed ${names.join(", ")}`;
    if (closedNow) notify(current, closedNow);
  }

  const weather = current.mirror.get(WEATHER_ID);
  const forecast = current.mirror.get(FORECAST_ID);
  const outside = weather ? num(weather.state.temperature, null) : null;
  const forecastMin = forecast ? num(forecast.state.temperature_min, null) : null;

  let coldest = null;
  for (const entry of current.mirror.values()) {
    if (!entry || entry.virtual || entry.id === STATUS_ID) continue;
    if (entry.type === "thermostat" || entry.type === "air_conditioner") continue;
    const temperature = num(entry.state.temperature, null);
    if (temperature === null) continue;
    if (!coldest || temperature < coldest.temperature) coldest = { entry, temperature };
  }
  const indoorFrost = coldest !== null && coldest.temperature <= cfg.indoorFrostC;
  const outdoorFreeze = (outside !== null && outside <= cfg.freezeC) ||
    (forecastMin !== null && forecastMin <= cfg.freezeC);
  let freezeRisk = "";
  if (outdoorFreeze) {
    const value = forecastMin !== null && forecastMin < (outside ?? Infinity) ? forecastMin : outside;
    freezeRisk = `outside ${round1(value)}°C`;
  } else if (indoorFrost) {
    freezeRisk = `${labelFor(coldest.entry)} ${round1(coldest.temperature)}°C`;
  }
  const alert = current.enabled && (confirmed.length > 0 || Boolean(freezeRisk));

  const closedValves = configuredValves.filter((valve) => isValve(valve) && !truthyOn(valve.state.on));
  const leakNames = confirmed.map(labelFor);
  const confirming = statuses.filter((s) => s.state === "confirming").map((s) => labelFor(s.entry));
  const reminderValves = [...current.closedByUs]
    .map((id) => current.mirror.get(id))
    .filter(Boolean);
  const reminder = !confirmed.length && reminderValves.length
    ? `Water valve closed by Water Watch (${reminderValves.map(labelFor).join(", ")}) — check before reopening`
    : "";

  let statusText = "No leaks detected";
  if (!current.enabled) statusText = "Water Watch paused";
  else if (closedNow) statusText = closedNow;
  else if (confirmed.length) {
    const valvesNote = !configuredValves.length
      ? " — no valve selected"
      : closedValves.length ? " — valve already closed" : " — close the water valve";
    statusText = `Leak detected: ${leakNames.join(", ")}${valvesNote}`;
  } else if (confirming.length) statusText = `Water detected at ${confirming.join(", ")} — confirming`;
  else if (freezeRisk) statusText = `Freeze risk — ${freezeRisk}`;
  else if (reminder) statusText = reminder;
  else if (!leakSensors.length) statusText = "No leak sensors found yet";
  else {
    const outsideNote = outside === null ? "" : `, outside ${round1(outside)}°C`;
    statusText = `No leaks — ${leakSensors.length} sensor${leakSensors.length === 1 ? "" : "s"} dry${outsideNote}`;
  }

  const lines = [];
  for (const status of statuses) lines.push(`${labelFor(status.entry)}: ${status.text}`);
  for (const valve of configuredValves) {
    if (!isValve(valve)) continue;
    const open = truthyOn(valve.state.on);
    lines.push(`${labelFor(valve)}: ${open ? "open" : "closed"}${!open && current.closedByUs.has(valve.id) ? " by Water Watch — check before reopening" : ""}`);
  }
  if (cfg.valves.length && !configuredValves.length) lines.push("Selected valve(s) are not on the hub yet.");
  if (leakSensors.length && !cfg.valves.length) lines.push("No shut-off valve selected — alerts only. Pick your main valve under Advanced.");
  if (outside !== null || forecastMin !== null) {
    const bits = [];
    if (outside !== null) bits.push(`${round1(outside)}°C now`);
    if (forecastMin !== null) bits.push(`forecast low ${round1(forecastMin)}°C`);
    lines.push(`Outside: ${bits.join(", ")}${freezeRisk ? ` — freeze risk` : ""}`);
  }
  if (indoorFrost) lines.push(`Cold room: ${labelFor(coldest.entry)} at ${round1(coldest.temperature)}°C — heating may have failed`);
  if (!lines.length) lines.push("No leak sensors or weather readings yet.");
  const details = lines.join("\n");

  const subtitle = !current.enabled
    ? "Paused — water watch is off"
    : leakSensors.length || configuredValves.length
      ? statusText
      : "Waiting for leak sensors";

  const patch = {
    on: current.enabled,
    status_text: statusText,
    alert,
    leak_active: confirmed.length,
    leak_names: leakNames.join(", "),
    valves_closed: closedValves.length,
    freeze_risk: freezeRisk,
    outside_temp: outside === null ? "" : round1(outside),
    details,
  };
  current.api.updateDeviceState(STATUS_ID, patch);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Water Watch",
    type: "sensor",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "water",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function initialState() {
  return {
    on: true,
    status_text: "No leak sensors found yet",
    alert: false,
    leak_active: 0,
    leak_names: "",
    valves_closed: 0,
    freeze_risk: "",
    outside_temp: "",
    details: "No leak sensors or weather readings yet.",
  };
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  state = {
    api,
    cfg,
    mirror: new Map(),
    overrides: new Map(),
    lastIssued: new Map(),
    leakSince: new Map(),
    closedByUs: new Set(),
    enabled: readEnabled(),
    subtitle: null,
    timer: null,
    disposers: [],
    stopped: false,
    now: nowMs,
  };

  const patch = { ...initialState(), on: state.enabled };
  state.api.registerDevice(statusDevice(
    patch,
    state.enabled ? "Waiting for leak sensors" : "Paused — water watch is off",
  ));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      writeEnabled(current.enabled);
      evaluate(current);
      log("info", current.enabled ? "Water Watch enabled from the app" : "Water Watch paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction((action) => {
      const current = state;
      if (action === "discover") {
        if (!current) return { candidates: [], message: "Plugin is not running." };
        const candidates = valveCandidates(current);
        return candidates.length
          ? { candidates }
          : { candidates: [], message: "No water valves on the hub yet." };
      }
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) return { ok: false, message: "Water Watch is paused — switch it on first." };
      const sensors = [...current.mirror.values()].filter(isLeakSensor);
      if (!sensors.length) return { ok: false, message: "No leak sensors found on the hub yet." };
      const weather = current.mirror.get(WEATHER_ID);
      const outside = weather ? num(weather.state.temperature, null) : null;
      const valves = current.cfg.valves.filter((id) => isValve(current.mirror.get(id))).length;
      return {
        ok: true,
        message: `${sensors.length} leak sensor(s), ${valves} valve(s) selected${outside === null ? "" : `, outside ${round1(outside)}°C`}.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      evaluate(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped || !event || !event.deviceId) return;
      const id = String(event.deviceId);
      const before = current.mirror.get(id);
      const previousOn = before && before.state ? before.state.on : undefined;
      const entry = noteMirror(current, event);
      if (!entry) return;
      if (current.cfg.valves.includes(id) && event.state && "on" in event.state) {
        const incoming = truthyOn(event.state.on);
        const prior = previousOn === undefined ? undefined : truthyOn(previousOn);
        const issued = current.lastIssued.get(id);
        const now = Number(current.now());
        const echo = issued && issued.value === incoming;
        const inFlight = issued && now >= issued.at && now - issued.at < COMMAND_GRACE_MS;
        if (prior !== undefined && incoming !== prior && !echo) {
          if (inFlight) {
            entry.state.on = previousOn;
          } else {
            current.overrides.set(id, now + current.cfg.overrideMs);
            current.closedByUs.delete(id);
            current.lastIssued.delete(id);
            log("info", `${labelFor(entry)}: switched by hand — leaving it alone`);
          }
        }
      }
      const relevant = id === WEATHER_ID || id === FORECAST_ID ||
        isLeakSensor(entry) || isValve(entry) || entry.state.temperature !== undefined;
      if (relevant) evaluate(current);
    }),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => evaluate(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  start(config, api); // start() stops the previous run first
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  state = null;
}

function __tick() {
  evaluate(state);
}
function __setNow(fn) {
  clockOverride = fn || null;
}

module.exports = { start, setConfig, stop, __tick, __setNow };
