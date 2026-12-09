# PiLocal Production

## Active configuration

- PiLocal exposes one local provider at `127.0.0.1:30143/v1`.
- Flash-Next uses Splash 1.8.0, `ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF`, IQ3_S, DFlash2, BF16 KV, FP32 state, exact cached states, 262,144 effective context, 245,760 input, and 16,384 output.
- Qwen4 uses the existing oMLX worker with `mlx-community/Qwen4-35B-A3B-oQ4e-mtp`, 262,144 effective context, 253,952 input, 8,192 output, and two request slots.
- Native reasoning and generation budgets are configured in `roles.json`.
- All active model weights are under `/Users/liyitian/Models`.
- Only one inference backend is resident; the controller unloads and loads Flash/Qwen as requests arrive.

## State and isolation

- Flash cache identities include role, repository, revision, artifact, backend, backend version, and context.
- Pi session affinity and project roots are sent to the controller; raw session IDs are hashed with project scope.
- Flash→Qwen→Flash handoffs restore persistent disk state without sharing state across projects.
- 32K and 128K cache restoration behavior is preserved.

## Operations

```sh
cd ~/Projects/pi-local-models
node prepare-pi.mjs
./service start
./service status
./service monitor
./service stop
```

Manual load/unload is available in the monitor model menu and through `POST /model-residency`.

### Cooling

`./service start` uses ThermalForge's owner-only daemon socket. If the daemon is missing or inaccessible, startup offers the one-time `sudo thermalforge install` path in the terminal. The installer registers the root helper with launchd and grants the invoking user access to the socket. PiLocal and its backends run as the normal user. Startup verifies that the helper can set maximum targets and restore Apple Auto before starting the inference backend.

Adaptive is selected on each controller start. It reads active macOS power settings with read-only `/usr/bin/pmset -g` approximately every five seconds: Low Power Mode uses Apple Auto; Automatic or High Power uses Smart Max. Unavailable or unrecognised power telemetry uses Apple Auto and is shown as unknown, without blocking inference. Press `F` in the monitor to override immediately with Apple Auto or Smart Max, or `C` to cycle Adaptive, Apple Auto, Smart Max and Max. The selection lasts for the controller session. No model restart or additional administrator prompt is needed for mode changes. Pending runnable or admitted inference starts a supervised maximum-fan hold asynchronously. The controller releases it after two idle seconds, with a heat-soak hold above 75 °C capped at 180 seconds. `./service status` and monitor diagnostics show the SMC mode, target RPM and tachometer RPM for each fan. The ThermalForge watchdog restores Apple Auto if controller heartbeats stop. Normal shutdown commands and verifies the same reset.

The local installer at `bin/thermalforge` was built from ThermalForge 0.2.3 upstream commit `42bb5345bc0a8d41a9c47719c3ceb0fbc7249687` using its locked SwiftPM dependencies and `swift build --disable-automatic-resolution -c release --product thermalforge`. Two path literals were changed before the build. In `Sources/ThermalForgeCore/Daemon.swift` the installed executable moved from `/usr/local/bin/thermalforge` to `/Library/PrivilegedHelperTools/com.thermalforge.daemon`. In `Sources/thermalforge/ThermalForge.swift` the installer's directory creation uses `/Library/PrivilegedHelperTools`. This Mac's `/usr/local/bin` is writable by the logged-in user. The installer, protocol and watchdog otherwise use the upstream implementation. The deployed binary's SHA-256 is `e7d0b6524febb4ac477b8b4ccd7a2fa05b32af2f560c703349759702a1dbf03f`. [ThermalForge source](https://github.com/ProducerGuy/ThermalForge/tree/42bb5345bc0a8d41a9c47719c3ceb0fbc7249687)


## Verification

```sh
node --test delegation.test.mjs monitor.test.mjs cooling.test.mjs
node monitor.acceptance.mjs
node --check controller.mjs
node --check prepare-pi.mjs
node --check monitor.mjs
python3 -m py_compile omlx-monitor.py
```

Live acceptance includes idle controller state, Pi Web reachability, Flash→Qwen→Flash residency, tool success, cache restoration, project isolation, and manual model controls.
