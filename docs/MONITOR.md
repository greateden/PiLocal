# Monitor

Run `./service monitor` while the services are running. The default view
reads controller and Web status. Piped output is a single plain snapshot.

| Key | Action |
| --- | --- |
| D | Toggle model and request details |
| L | Select a model with the arrow keys and Enter. Confirm a swap or unload. |
| O | Open Pi Web in the default browser |
| H or ? | Show metric definitions |
| Esc | Close a menu |
| Q or Ctrl-C | Quit the monitor |

Flash rates come from Splash counters. Qwen reports scheduler measurements.
Packed sequences can share the same prefill interval. Do not sum their rates
or add backend allocation to process RSS. Sensor readings describe the Mac.
An idle sampler may show the previous reading. Use
`node tests/monitor.acceptance.mjs` for a read-only check on an idle controller.
