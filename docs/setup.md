# Setup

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
   the paths in `config/roles.json` or edit those paths. Keep revision and
   fingerprint in sync with the actual files. The controller uses them as
   cache identifiers. It does not authenticate the weights. No models or
   runtimes are bundled.
3. Run the following as your normal user.

```sh
deps=/opt/homebrew/lib/node_modules/@agegr/pi-web/node_modules
test -d "$deps/typebox" && test -d "$deps/@earendil-works/pi-tui" && ln -s "$deps" node_modules
node --test tests/*.test.mjs
python3 -m unittest discover
./service start chat
```

Open the printed Chat address. Startup uses local weights offline. **Auto web
may send keywords to public providers.** Choose Web off for private work.
Uploaded files stay local. Treat Chat history, logs and caches as private.

For optional oMLX, supply a project `venv` with oMLX 0.8.6rc1 and link
`state/qwen/models/qwen` to the verified directory in `config/roles.json` before
delegating. This backend allows model code. Use only trusted artefacts.
Optional MLX document ranking falls back to text matching.

The controller uses loopback port 30143, Splash 30144 and oMLX 30145.
Pi Web listens on 30146 behind the proxy on 30142. The tested Mac has
128 GB of unified memory. Flash uses BF16 KV and FP32 recurrent state.
Private provider limits can be stored under `pi-agent/limits.json` as an
array of objects with `provider`, `id`, `contextWindow`, `maxTokens` and
optional `compaction`. The local models use the repository configuration.

## Updates and recovery

Finish or stop supervised work and run `./service stop` before updating.
Use `git pull --ff-only` on a clean main branch. For a temporary rollback,
switch to a reviewed release with `git switch --detach COMMIT`. Check paths
and cooling behaviour before starting older software. Stop services and
use `git switch main` to return. Keep private data and weights in place.
