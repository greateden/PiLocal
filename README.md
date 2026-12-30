# PiLocal

PiLocal runs local Chat and tool-enabled Pi sessions on an Apple Silicon Mac.
The tested machine has an M5 Max and 128 GB of unified memory. Large models
require substantial free memory and disk space.

## How it works

- `service` starts two per-user launchd jobs. The Web proxy on loopback port
  30142 serves Chat and Overnight controls alongside Pi Web (30146).
- `controller.mjs` on 30143 queues work for **one resident backend**. Flash
  Next IQ3_S on Splash 1.8.0 (30144) is the default. DFlash2 drafts tokens,
  Flash checks them and session-scoped caches reuse prefixes. The target
  uses BF16 KV, FP32 recurrent state and exact cached states.
- Optional Qwen4 35B A3B on oMLX (30145) handles delegated work. Switching
  models unloads the other backend. Keep short tasks on Flash.
- Chat has no project tools. Pi can use tools in your project. The Research
  extension records evidence and the Python supervisor continues a selected
  Pi session under a deadline.

## Set up

Use a trusted, single-user Mac. Local ports have no account authentication.
Keep them on loopback. Review inherited Pi extensions and providers first.
Startup shares existing Pi sessions and credentials through links under
`pi-agent/` and copies provider settings from `~/.pi/agent/`.

Clone the project, then check these prerequisites before starting it.

```sh
git clone https://github.com/greateden/PiLocal.git pi-local-models
cd pi-local-models
```

1. Provide Node (tested on 26), Python 3.12, macmon, Splash, Pi and Pi Web.
   The launcher expects Homebrew-style paths under `/opt/homebrew/bin`.
   Tested packages were `@earendil-works/pi-coding-agent` 1.8.0 and
   `@agegr/pi-web` 0.20.0. Use the matching Pi Web dependency tree for
   TypeBox and Pi TUI. Check the path before creating the link below.
2. Put your verified local Flash weights, projector and DFlash2 draft at
   the paths in `roles.json` or edit those paths. Keep revision and
   fingerprint in sync with the actual files. The controller uses them as
   cache identifiers. It does not authenticate the weights. No models or
   runtimes are bundled.
3. Run the following as your normal user.

```sh
deps=/opt/homebrew/lib/node_modules/@agegr/pi-web/node_modules
test -d "$deps/typebox" && test -d "$deps/@earendil-works/pi-tui" && ln -s "$deps" node_modules
node --test *.test.mjs
python3 -m unittest discover
./service start chat
```

Open the printed Chat address. Startup uses local weights offline. **Auto web
may send keywords to public providers.** Choose Web off for private work.
Uploaded files stay local. Treat Chat history, logs and caches as private.

For optional oMLX, supply a project `venv` with oMLX 0.8.6rc1 and link
`state/qwen/models/qwen` to the verified directory in `roles.json` before
delegating. This backend allows model code. Use only trusted artefacts.
Optional MLX document ranking falls back to text matching.

## Choose a strategy

Chat accepts `--strategy`. In Pi, use `/strategy` followed by the same name.
Power profiles are separate.

| Strategy | Where it helps | Limit |
| --- | --- | --- |
| `standard` | Direct answers and everyday questions | Default reference |
| `max` | Broader source coverage and alternatives. Eligible short prompts can use two parallel sketches on Day or Max power. Pi exposes a rival proposal tool. | Sketches share a model and can agree for the wrong reason. |
| `ultra` | Exact arithmetic, single-file table checks and independent Pi checks on complete reads | Inspect the receipt and assumptions. Correct arithmetic cannot establish causality. |
| `persistent` | Retain goals and corrections, retry interrupted Chat offline and supervise longer Pi tasks | Chat retries from saved evidence. Only the Pi supervisor runs tools autonomously. |

```sh
./service chat --search off 'Explain prefix reuse.'
./service chat --strategy max --search off 'Propose alternative explanations for a sensor drift.'
./service chat --strategy ultra --search off '47 crates of 319, less 83. How many remain? Integer only.'
./service chat --strategy ultra --file rows.csv 'Check the paired mean and counterexamples.'
./service chat --strategy persistent --id "$ID" --resume
./service status
./service monitor
```

Use the Chat UUID printed by the CLI for `--id`. Resume applies to the last
unfinished Persistent answer. An explicit `--effort none` selects direct
generation. Ultra recognises columns `id,before,after` or `id,split` in one
CSV or TSV. Its receipt covers all rows even when Chat sees only excerpts.
For short JSON count requests with a complete reconstruction, Auto can skip
hidden reasoning. Choose explicit effort for conditional analysis. For
literal arithmetic in a new chat, Ultra uses exact rational operations.
Word problems retain model reasoning.

## Power and Overnight

`./service start chat` selects Battery (25% duty target). For AC use
`./service start research` for Night (50%) or `./service profile day` (80%).
Night and Battery leave fans automatic. Day and Max can use an existing
ThermalForge helper. Without it, macOS manages the fans. Standard power
has no duty gate. Admission waits cannot cap an in-flight request's heat.
Use `./service profile` to check source and macOS energy mode separately.
Prefer one stream on battery and in Low Power Mode.

In Pi Web select a local session, run `/strategy persistent`, optionally
`/research on`, then give the objective, permitted actions and stop rules.
Use the Overnight panel or the Pi **session** ID, distinct from a Chat UUID.

```sh
python3 overnight.py start --session-id "$ID" --hours 4
python3 overnight.py status --session-id "$ID"
python3 overnight.py pause --session-id "$ID"
python3 overnight.py resume --session-id "$ID"
python3 overnight.py stop --session-id "$ID"
```

Pause takes effect at a turn boundary. Resume is explicit, checks the
checkpoint and keeps the original deadline. Stop is terminal. Check status
before editing the same session or stopping services. Never assume a tool
completed just because its process ended.

## Evidence and rollback

Two short streams on one warm Flash instance produced 320 tokens in
2.13 s batched versus 3.00 s serially (mean of two runs each). Each stream
slowed down. This backend throughput test says nothing about answer quality.
A warm AC High Power trial returned the same correct arithmetic result
in 0.14 s using the CPU versus 4.75 s with Standard. A creative comparison
took 5.85 s with Max versus 4.07 s with Standard. The Max test assumed that changing outlets changes circuits.

On two new synthetic CSVs, Ultra correctly counted repeated observations
and split overlap in 2.14 s and 1.75 s. Standard hit the energy guard on
the first and missed 12 shared IDs on the second. Both used a warm Day
controller on AC High Power with the same 9 s and 700 J request guards.
System sampling can overshoot. These examples do not establish a general
reasoning gain.

See [operating checks](PRODUCTION_RELIABILITY.md) and [monitor keys](MONITOR.md).

To roll back, finish or stop supervised work, run `./service stop` and keep
your original checkout, private state and weights intact. Create a separate
worktree for the previous baseline and review its older configuration before use.

```sh
git worktree add --detach ../pilocal-previous 0f3097e9
```
