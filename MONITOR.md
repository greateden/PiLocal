# Live CLI Monitor

Launch from a terminal while the local services are already running:

```sh
"$HOME/Projects/pi-local-models/service" monitor
```

With the controller idle, run `node monitor.acceptance.mjs` for a read-only smoke check. It refuses to run while controller requests are active or queued.

Apart from explicit model and cooling keyboard controls, the monitor is passive: it reads the controller and Pi Web local GET endpoints and periodically reads macOS pressure, swap, and backend process RSS. It never submits inference or starts/reloads a service. Model and cooling changes are explicit user actions. `O` only runs macOS `open` for the displayed Pi Web URL. If Pi Web is unreachable, the dashboard reports that instead of starting it.

## Keyboard

- `O`: Open Pi Web in the default browser.
- `D`: Toggle the model cards and request diagnostics.
- `L`: Open model management.
- `F`: Toggle Apple Auto ↔ Smart Max immediately (manual override).
- `C`: Cycle Adaptive → Apple Auto → Smart Max → Max → Adaptive. Adaptive follows the active macOS Low Power Mode and is selected at controller startup. Switching modes does not reload models. The dashboard shows the selected policy and effective mode.
- `H` or `?`: Show metric definitions; press `H`, `?`, or `Esc` to return.
- `↑`, `↓`, `PgUp`, `PgDn`, `Home` and `End` scroll overflowing views.
- `Q` or `Ctrl-C`: Quit. Terminal raw mode, cursor, and alternate screen are restored.

The link uses OSC 8 where supported. The wide layout shows the URL when hyperlinks are unavailable. The metric guide includes the address at every width. Hyperlinks are enabled for known supporting terminals, and colors are disabled by `NO_COLOR` or `TERM=dumb`. Cards sit side by side in wide terminals and stack in narrow ones. Only changed rows redraw between resizes. When stdout is not a TTY, it prints one plain-text snapshot and exits instead of scrolling continuously.

## Metric provenance

- Flash/Splash metrics come from Prometheus counters: measured prefill/decode rates, scheduler phase, model memory, and effective context. Per-request cache restoration details are available in the completion usage, not retained in the monitor history. Rates are never inferred from SSE chunks.
- Qwen prefill is reported per sequence from measured oMLX scheduler prefill-forward work. Packed prefill assigns the shared batch forward duration to each participating sequence, so per-sequence rates are not additive and are not an overall engine rate.
- The Qwen card shows combined live decode. Diagnostics also show per-request rates. They use deltas of scheduler `completion_tokens` over elapsed time; speculative draft tokens that were not accepted are excluded. They do not use SSE chunk counts.
- The five-minute prefill average and decode minimum/maximum use successful completed measurements in the rolling five-minute window. The last completed measurements remain visible with their age, including while a backend is unloaded.
- `—` means unavailable; `idle`, `inactive`, `warming`, and known `stale` states are shown separately. A numeric `0.0` is a measured zero. oMLX scheduler rate windows reset on request changes, counter rollback, missing samples, and long polling gaps.
- Input budget comes from `roles.json`; effective context is reported by the controller; model maximum comes from model metadata. A `*` marks controller token-check input estimates. Prompt and response text are not retained by monitor telemetry. Session-cache identities are scoped by project and Pi session without storing the raw project path.
- System pressure and swap come from macOS `sysctl`; backend allocation and process RSS are separate accounting sources and should not be added together. RSS is `ps` process RSS attributed to the corresponding backend PID. The monitor does not directly sample GPU utilization or power; any thermal information shown is controller-reported.

## Limitations

Live rates can be unavailable while a backend is changing phase or before an oMLX rate window is established. Five-minute statistics omit zero-rate completed samples. Process RSS and backend allocation measurements describe different memory accounting sources and should not be added together. The detailed context bar uses input plus accepted output only when both are known; otherwise it is explicitly input-only.

The controller does not hot-reload `telemetry.mjs`. Telemetry-state changes on disk take effect at its next normal start; the monitor UI itself can be updated and relaunched without restarting the controller.
