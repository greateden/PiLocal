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

## Fast console (opt-in candidate)

Run `./service fast` for Qwen4 Ultra or `./service fast --model nano --mode standard`.
Prefer Nano Standard for research, long documents and multilingual work.
This offline text console needs AC power, `macmon` and the existing private
Splash 1.9.3 runtime, weights and DFlash2 drafts listed in `src/fast_runtime.py`.
It downloads nothing. Use one console at a time. `/load` warms the selected
model. `/model q4` and `/model nano` unload the previous model and clear chat.
Use `/new` to clear the conversation, `/paste` for multiple lines (end with a
single dot), `/stats` for timings and checks and `/status` for the current mode.

- `/mode standard` streams ordinary replies. Nano can still spend tokens thinking.
- `/mode max` compares alternatives and distinguishing tests in one pass
  when asked for competing hypotheses or strategies.
- `/mode ultra` adds selective Qwen4 reasoning, exact calculations, checks on
  supported fenced CSV/TSV tables and bounded Python expressions with examples.
  It holds replaceable drafts until selection. Table measurements appear
  separately on stderr. Check directions, units and interpretation yourself.
  Passing examples gives no guarantee on other inputs.
- `/mode persistent` saves each request as a separate text task (one hour by
  default, configurable with `--hours`). In any mode, try
  `/task 2 Outline the study || Identify limitations :: contains sampling`
  or `/plan 2 Assess the study design` for a draft, review and final answer.
  A required phrase checks literal presence only. Review may be skipped near
  the deadline. Delivery records text completion, not scientific validity.

Ctrl-C interrupts generation and pauses open work. Use `/list`, `/read ID`,
`/resume ID`, `/revise ID new goal` or `/cancel ID`. After restarting, use
`./service fast --resume ID`. Revision and restart preserve the original
wall-clock deadline. Checkpoints in `state/fast/` contain private plain text.
Ordinary chat has no tools, web access or background jobs. Keep conversations
within the 16,384-token context. Discard interrupted streams.

Use `/quit` to release the model. Return to production with
`./service start chat` and `./service chat --search off 'Hello'`. Fast runs outside the controller's
duty profiles. It does not change production or macOS power settings.

### Continue a research project (Phase IV, opt-in)

From this checkout on AC, use macOS Low Power Mode. Put a short handover in
`RESEARCH.md` ([template](docs/RESEARCH.md)) or point `--brief` at an existing
project-relative Markdown or text file. Supply only a dedicated, shareable
research directory. Every included file is available to the local model and,
with execution enabled, to generated code. Keep credentials and unrelated data
outside it. The project stays read-only.

```sh
./service fast --project ~/Projects/example-research --execute
```

Project mode defaults to Nano Standard (IQ3_XXS, 64K, auto activations,
int8 KV). `--model nano-s` selects the optional IQ3_S asset in
`output/phase4/assets/`. `--model q4` uses 32K in project mode. Type `/brief`, `/files` and `/continue`,
or enter a new objective directly. Each new goal starts a separate run.
`/mode max` explores two independent prompts first. `/mode ultra` reviews a draft against
the evidence. `/mode persistent` adds planning and review. All checkpoint after
each action. Ctrl-C pauses, `/resume` continues the latest run and `/revise GOAL`
retains prior evidence with a new objective. Reopen with the same project, model
and checks after quitting. Re-grant `--execute` if needed. File changes require a new run. The original deadline
(`--hours 1` by default) survives restarts. `/cancel` closes the latest run.
Use `/chat` for ordinary prompts, `/project` to return and `/quit` to unload.

- Without `--execute`, tools only search or read the snapshot, including PDF
  pages with a text layer. Text and code formats are listed in
  `src/research_tools.py`. Hidden files, links and some runtime folders are
  skipped. Limit the selection to 2,000 files and 128 MiB. Extracts can be
  partial. Ask for specific paths, lines or pages.
- `--execute` enables disposable Python copies, including project imports,
  in a macOS sandbox with no network, subprocesses or writes. Each call has
  a 40 s wall deadline, 25 s CPU budget, sampled 2 GiB RSS limit and 64 KiB
  output limit. PDF and Python use the installed python.org 3.12 framework
  at the path in `research_tools.py`, with pypdf, NumPy, SciPy and pandas.
  Verify locally with `python3 -B -m unittest tests.test_research`.
  These private macOS interfaces can change. Recheck the sandbox tests after
  upgrades. Use trusted inputs. This is not a virtual machine.
- Add `--check tests/check.py` to run an original Python script against staged
  files. Use assertions or a non-zero exit on failure. Add
  `--compare trials.csv lower` (or `higher`) for an independent after-minus-before
  calculation on numeric `id,before,after` rows weighted equally per ID.
- Inspect the saved `HANDOVER.md`, `changes.diff`, code and `record.json` under
  `state/fast/projects/` before applying patches or sharing selected findings
  with a cloud assistant. `/export` makes another private copy. With `--execute`,
  `/replay` repeats the latest analyses and compares their outputs. Outputs are
  untrusted and may contain private data. Exit status records execution only.
  Check claims of reuse against the actual steps. The model can misinterpret correct results. Nothing is sent automatically.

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
