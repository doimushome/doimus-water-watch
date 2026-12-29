"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-water-watch";
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0);

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  plugin.stop();
  plugin.__setNow(null);
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "water-watch-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    logs: [],
    notifications: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) h.handlers[name] = null;
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    subscribeDeviceEvents: () => {
      h.subscribed++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
    notify: (title, body, data) => h.notifications.push({ title, body, data }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  return h;
}

function device(id, name, type, room, state, caps) {
  return {
    id,
    name,
    type,
    room,
    plugin_id: "test",
    capabilities: caps || Object.keys(state),
    state,
  };
}

const leak = (active = false) => device("leak-1", "Kitchen leak", "sensor", "Kitchen", { leak: active }, ["leak"]);
const valve = (open = true) => device("valve-1", "Water main", "valve", "Utility", { on: open }, ["on"]);
const weather = (t = 8, low = 5) => [
  device("weather-core", "Weather", "sensor", "", { temperature: t }, ["temperature"]),
  device("weather-core-forecast-1", "Forecast Day 1", "sensor", "", { temperature_min: low }, ["temperature_min"]),
];
const roomSensor = (t = 20) => device("room-1", "Hall sensor", "sensor", "Hall", { temperature: t }, ["temperature"]);

const BASE = {
  auto_shutoff: true,
  valves: ["valve-1"],
  confirm_seconds: 30,
  freeze_outdoor_c: 2,
  indoor_frost_c: 5,
  override_minutes: 30,
  interval_seconds: 60,
};

function boot(config = BASE, devices = []) {
  freshDataDir();
  plugin.__setNow(() => T0 * 1000);
  const h = harness(config, devices);
  plugin.start(config, h.api);
  return h;
}

describe("virtual card", () => {
  test("registers one intelligence card with declarative rows", () => {
    const h = boot(BASE, []);
    const card = h.card();
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "water");
    assert.deepStrictEqual(card.capabilities, ["on"]);
    assert.deepStrictEqual(
      card.metadata.ui.sections[0].rows.map((r) => [r.type, r.key]),
      [
        ["value", "status_text"],
        ["value", "leak_active"],
        ["value", "valves_closed"],
        ["value", "freeze_risk"],
        ["value", "outside_temp"],
        ["value", "details"],
      ],
    );
    assert.match(h.status().status_text, /No leak sensors found yet/);
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();
  });
});

describe("leak response", () => {
  test("waits for confirmation, then closes the selected valve", () => {
    const h = boot(BASE, [leak(true), valve(true), ...weather()]);
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().status_text, /Water detected at Kitchen leak — confirming/);
    plugin.__setNow(() => (T0 + 31) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, [{ id: "valve-1", key: "on", value: false }]);
    assert.strictEqual(h.status().alert, true);
    assert.strictEqual(h.status().leak_active, 1);
    assert.strictEqual(h.status().valves_closed, 1);
    assert.match(h.status().status_text, /Leak detected — closed Water main/);
    assert.match(h.status().details, /Kitchen leak: LEAK \(31 s\)/);
    plugin.stop();
  });

  test("keeps the valve closed after the leak clears and reminds the user", () => {
    const h = boot(BASE, [leak(true), valve(true), ...weather()]);
    plugin.__setNow(() => (T0 + 31) * 1000);
    plugin.__tick();
    h.emit({ deviceId: "leak-1", state: { leak: false } });
    assert.strictEqual(h.status().alert, false);
    assert.match(h.status().status_text, /Water valve closed by Water Watch \(Water main\)/);
    assert.deepStrictEqual(h.commands, [{ id: "valve-1", key: "on", value: false }]);
    plugin.stop();
  });

  test("does not close a valve when auto shut-off is off", () => {
    const h = boot({ ...BASE, auto_shutoff: false }, [leak(true), valve(true)]);
    plugin.__setNow(() => (T0 + 31) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().status_text, /Leak detected: Kitchen leak — close the water valve/);
    plugin.stop();
  });

  test("alerts without a valve when none is selected", () => {
    const h = boot({ ...BASE, valves: [] }, [leak(true), valve(true)]);
    plugin.__setNow(() => (T0 + 31) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().status_text, /no valve selected/);
    assert.match(h.status().details, /alerts only/);
    plugin.stop();
  });

  test("respects a valve reopened by hand for the override period", () => {
    const h = boot(BASE, [leak(true), valve(true)]);
    plugin.__setNow(() => (T0 + 31) * 1000);
    plugin.__tick();
    plugin.__setNow(() => (T0 + 31 + 20) * 1000); // past the command grace window
    h.emit({ deviceId: "valve-1", state: { on: true } });
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    assert.match(h.status().details, /Kitchen leak: LEAK/);
    plugin.__setNow(() => (T0 + 31 + 20 + 31 * 60) * 1000);
    plugin.__tick();
    assert.equal(h.commands.length, 2);
    assert.strictEqual(h.commands[1].value, false);
    plugin.stop();
  });

  test("a stale valve echo does not re-close, pause or re-notify", () => {
    const h = boot(BASE, [leak(true), valve(true)]);
    plugin.__setNow(() => (T0 + 31) * 1000);
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    assert.strictEqual(h.notifications.length, 1);
    plugin.__setNow(() => (T0 + 31 + 5) * 1000);
    h.emit({ deviceId: "valve-1", state: { on: true } });
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    assert.strictEqual(h.notifications.length, 1);
    assert.match(h.status().details, /Kitchen leak: LEAK/);
    plugin.stop();
  });
});

describe("freeze risk", () => {
  test("warns on an outdoor forecast freeze", () => {
    const h = boot(BASE, [leak(false), ...weather(1, -2), roomSensor(20)]);
    assert.strictEqual(h.status().alert, true);
    assert.match(h.status().freeze_risk, /outside -2°C/);
    assert.match(h.status().status_text, /Freeze risk/);
    plugin.stop();
  });

  test("warns when an indoor room is freezing", () => {
    const h = boot(BASE, [leak(false), ...weather(8, 5), roomSensor(4)]);
    assert.match(h.status().freeze_risk, /Hall sensor 4°C/);
    assert.match(h.status().details, /heating may have failed/);
    plugin.stop();
  });

  test("reports an all-clear card", () => {
    const h = boot(BASE, [leak(false), valve(true), ...weather(8, 5), roomSensor(20)]);
    assert.strictEqual(h.status().alert, false);
    assert.match(h.status().status_text, /No leaks — 1 sensor dry, outside 8°C/);
    plugin.stop();
  });
});

describe("actions and persistence", () => {
  test("discover offers valves only", () => {
    const h = boot(BASE, [valve(true), leak(false)]);
    const result = h.action("discover");
    assert.deepStrictEqual(result.candidates, [
      { value: "valve-1", label: "Utility · Water main" },
    ]);
    plugin.stop();
  });

  test("testConfig summarises sensors, valves and weather", () => {
    const h = boot(BASE, [leak(false), valve(true), ...weather(8, 5)]);
    const result = h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /1 leak sensor\(s\), 1 valve\(s\) selected, outside 8°C/);
    plugin.stop();
  });

  test("persists the master switch and stays hands-off while paused", () => {
    const h = boot(BASE, [leak(true), valve(true)]);
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    plugin.__setNow(() => (T0 + 31) * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.status().status_text, /paused/);
    plugin.stop();
    const h2 = harness(BASE, [leak(true), valve(true)]);
    plugin.__setNow(() => (T0 + 60) * 1000);
    plugin.start(BASE, h2.api);
    assert.strictEqual(h2.status().on, false);
    plugin.stop();
  });
});
