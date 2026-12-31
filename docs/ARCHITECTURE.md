# Architecture

## How it works

1. `ffmpeg -i <source> -an -vf fps=<fps>,scale=<pixels>:-2` writes numbered
   PNGs.
2. The PNGs are read into memory as data URIs.
3. A timer advances the frame index, and the panel sets its `<image>` source to
   the next entry.

Opening is one path. `/media`, a message marker and an external RPC call all
ask the plugin, the plugin calls its own RPC (`context.client.rpc(Media).open`),
the server part emits, and the TUI's subscription renders. Nothing shells out,
and if the server part is not loaded the call rejects and the local opener runs
instead.

Extraction is cached per source path, size, modification time, and the settings
that change the pixels. A restart reuses the previous frames; editing the clip
re-extracts. Each source gets its own directory under the system temp
directory, created owner-only. A failed extraction leaves nothing behind, and a
staging directory left by a killed run is swept an hour later.

A live source (`--live`, or a live scheme or `.mjpg` URL) takes a different
path: a long-lived async ffmpeg child writes PNG frames to a pipe, a splitter
cuts the pipe into frames, and the panel shows the newest one from a bounded
ring. There is no extraction wait and no cache. For a growing local file, a
small feeder follows the appended bytes into ffmpeg's stdin (ffmpeg itself
stops at a regular file's current end of file). ffmpeg's stream analysis is
bounded (`-analyzeduration`/`-probesize`) so the first frame arrives after
about a second of media instead of at end of file. `esc` closes the panel and
terminates ffmpeg and the feeder; a remote drop reconnects with backoff.

## Build

The published package is `dist/`, built by `npm run build` (also run by
`prepack`). The build is there on purpose: `babel-preset-solid` compiles the
panel JSX to `@opentui/solid` with Solid's getter wrapping, so the package does
not depend on the host's compiler being the right one. Babel is a devDependency;
nothing is added to what a user installs.
