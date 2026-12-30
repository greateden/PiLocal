# Operating checks

Use [the setup guide](../README.md) first. Keep one controller and one writer
per session. The controller refuses to start a backend on an occupied port.
An admission threshold only checks conditions before a request starts.

- Check `./service status` for residency, queued work, power and temperature.
  `node tests/monitor.acceptance.mjs` reads the live idle controller and Pi Web.
  It checks the monitor display and leaves residency unchanged.
- Use `./service profile battery` before unplugging. The battery profile
  refuses new work at or below 30% on battery. Use Night for quiet AC.
  macOS manages fan speed on every profile. PiLocal only reads sensor data.
- For a paired Chat screen on an idle Night installation with AC connected,
  run `node benchmarks/frontier-eval.mjs --ac`. Use `--matched 2048` to cap total generated
  tokens per arm or `--day` on Day power to allow branching. The screen
  uses the Chat HTTP handler and live controller with disposable histories.
  It writes private results under `output/`. Review blind answers before
  opening the key. A skipped arm leaves the comparison incomplete.
- Keep timings, first visible output, task correctness and scientific validity
  separate. Controller power windows include sampling tails and other
  system activity. Never treat them as per-model energy measurements.
- Keep the local session bank, logs and agent directory out of Git. Changing
  cache identity or precision can make a previously warm start cold.
