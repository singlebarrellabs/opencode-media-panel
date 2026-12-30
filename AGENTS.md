# AGENTS.md

OpenCode v2 plugin that plays GIFs and video in a session panel by extracting
frames with ffmpeg and swapping an image renderable on a timer. Global OpenCode
rules apply in addition to this file.

## Layout

- `src/index.ts`, `src/tui.tsx`: plugin entry and panel interface.
- `src/frames.ts`, `src/live.ts`, `src/rpc.ts`, `src/names.ts`, `src/options.ts`:
  file extraction, live sources, RPC, naming, option parsing.
- `scripts/build.mjs`: builds `dist/` with `babel-preset-solid`.
- `test/*.test.ts`: Vitest suite.
- `CHANGELOG.md`: release notes.

## Commands

Node 22 or newer (CI uses 24). `npm run check` runs typecheck, lint, build, and
tests. Individual scripts:

```bash
npm install
npm run typecheck
npm run lint
npm run build
npm test
npm run check
```

`npm test` needs `ffmpeg` on `PATH`; extraction tests skip without it, so
confirm Vitest reports 0 skipped before merge (CI installs ffmpeg). The
published package is `dist/`, built by `npm run build` or `prepack`.

## Traps

- The build is required: `babel-preset-solid` compiles the panel TSX with
  Solid's getter wrapping. Never publish raw TSX or hand-edit `dist/`.
- Plugin options and limits are documented in README; validate changes against
  the option table there.
- Live sources bypass the frame cache and one stream runs at a time.
- CI publishes from `.github/workflows/ci.yml` with npm trusted publishing;
  that filename must stay.
