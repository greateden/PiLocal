# PiLocal

Run Chat or a tool-enabled Pi session on an Apple Silicon Mac. One controller
keeps a single model resident. Flash Next IQ3_S on Splash 1.8.0 verifies
DFlash2 proposals and reuses exact session prefixes. Delegating to the
optional Qwen4 35B A3B backend swaps models.

## Start

On a [configured Mac](docs/setup.md), run the following as your normal user.

```sh
./service start chat
./service chat --search off 'Explain prefix reuse.'
./service chat --strategy ultra --file results.csv 'Check the paired mean.'
./service profile
./service monitor
./service stop
```

**Auto web can send search terms to public providers.** Use Web off for
private questions. Uploaded files stay local. Chat has no project tools.
Pi inherits your extensions, providers and project permissions.

## Strategies

Select a Chat strategy with `--strategy` or use `/strategy` in Pi.

| Strategy | Behaviour |
| --- | --- |
| Standard | One answer stream for everyday work |
| Max | Broader evidence and two short parallel sketches when eligible |
| Ultra | Exact literal arithmetic, table checks and independent checks on complete reads in Pi |
| Persistent | Retain corrections and resume unfinished work under the original deadline |

Manual effort overrides automatic selection. Word problems retain planning.
A numerical check alone cannot establish causality. For an interrupted
Persistent Chat use `./service chat --id "$ID" --resume` with the Chat UUID.

## Longer work

Run `./service start research`. In Pi Web select a disposable or authorised
project, set `/strategy persistent` and optionally `/research on`. State the
objective, permissions and stopping rules. Use the Overnight panel or the Pi
session ID, which differs from a Chat UUID.

```sh
./service overnight start --session-id "$ID" --hours 4
./service overnight status --session-id "$ID"
./service overnight pause --session-id "$ID"
./service overnight resume --session-id "$ID"
./service overnight stop --session-id "$ID"
```

Pause waits for a turn boundary. Resume checks the checkpoint and keeps
the deadline. Stop is terminal. Check status before editing a session or
stopping services. A Pi CLI that hides its session arguments can block
recovery in the same project.

## Power and maintenance

macOS controls the fans. PiLocal profiles control admission. Chat starts on
Battery (25% duty target), Research on Night (50%). On AC use
`./service profile day` for 80% or `./service profile max` for full duty
with admission checks. Check the actual macOS mode with `./service profile`.
A duty target cannot limit heat during a long request.

Find the controller and Pi extensions in `src/`, Chat handlers in `src/chat/`,
browser assets in `src/web/` and model settings in `config/`. Run
`node --test tests/*.test.mjs` and `python3 -m unittest discover` from the root.
See [setup and recovery](docs/setup.md), [operating checks](docs/PRODUCTION_RELIABILITY.md)
and [monitor controls](docs/MONITOR.md).
