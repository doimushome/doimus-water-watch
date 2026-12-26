# doimus-water-watch

A local Doimus **intelligence** for water safety. It watches your leak sensors
and the hub weather, confirms a leak before acting, closes the water valve you
select, and warns on pipe-freeze or a failing heating system. No account or
cloud of its own.

## What it does

- **Leak confirmation.** A leak (`leak` on a leak sensor) must stay active for
  **Leak confirmation time** (30 s default) before it counts, so a splash does
  not shut off the house.
- **Valve shut-off.** On a confirmed leak, every selected `valve` is closed
  (`on: false`). Only valves you list under **Water shut-off valves** are
  touched; with none selected the card only alerts.
- **Never reopens by itself.** A closed valve stays closed; the card reminds
  you to check before reopening. Reopening the valve by hand pauses automatic
  action for **Respect hand changes** (30 min).
- **Pipe-freeze warning.** Warns when the current or forecast outside
  temperature reaches **Outdoor pipe-freeze alert** (2 °C), or when a room
  temperature sensor reads at or below **Indoor frost alert** (5 °C) — a sign
  the heating may have failed.
- **One plain-language card.** `alert`, `leak_active`, `leak_names`,
  `valves_closed`, `freeze_risk`, `outside_temp` and `details` are available to
  automations too.

## Setup

1. Install the plugin with `devices:read`, `devices:write`, `devices:virtual`
   and `notifications`.
2. Open **Configure → Water shut-off valves** and tap **Scan** to pick your main
   water valve (Ring, Tuya and other `valve` devices that declare `on`).
3. Enable the hub's **Weather** service for outdoor freeze warnings.
4. Open **Intelligence → Water Watch** and leave the card switch on.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Close the water valve on a confirmed leak | on | Enables automatic shut-off. |
| Water shut-off valves | none | Valves to close on a confirmed leak. |
| Leak confirmation time | 30 s | How long a leak must stay active. |
| Outdoor pipe-freeze alert | 2 °C | Current or forecast outside threshold. |
| Indoor frost alert | 5 °C | Room sensor threshold (heating failure). |
| Send notifications | on | Push when the water valve is closed on a leak. |
| Respect hand changes | 30 min | Pause after a manual valve change. |
| Check interval | 60 s | Evaluation cadence. |

## Limits

- Leak sensors are detected from the `leak` state key or capability; smoke,
  gas and humidity sensors are not live-leak detectors.
- The valve is never reopened automatically, even after the leak clears.
- The card pushes when it closes the valve (**Send notifications**, on by
  default); for other alerts use its `alert` state in an automation.
- Freeze alerts use `weather-core` / `weather-core-forecast-1`; without the
  Weather service only indoor frost sensors are checked.

## Development

```bash
npm test
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md).
