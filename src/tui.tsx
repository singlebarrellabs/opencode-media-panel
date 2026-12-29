/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui";
import type { PanelInput } from "@opencode/plugin/tui/context";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { extractFrames } from "./frames";
import { isLiveSource, type LiveStatus, LiveStream } from "./live";
import { normalizeOptions, panelCells } from "./options";
import { Media } from "./rpc";

/** Opening name for this plugin's panel. Shared selection value, not a registry key. */
const PANEL = "media.panel";

// File names and ffmpeg messages reach the renderer as text. Replace control
// characters so neither can inject a terminal escape sequence.
const clean = (text: string): string => {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : char;
  }
  return out;
};

interface Clip {
  readonly id: number;
  readonly source: string;
  readonly frames: readonly string[];
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly loop: boolean;
  readonly truncated: boolean;
  /** Live sources arrive frame by frame; `frames` stays empty for them. */
  readonly live: boolean;
}

function MediaPanel(props: {
  readonly panel: PanelInput;
  readonly clip: Clip;
  readonly index: number;
  readonly paused: boolean;
  readonly togglePause: () => void;
  readonly onDispose?: (id: number) => void;
  /** Live-only display state; empty/zero for a file clip. */
  readonly liveFrame?: string;
  readonly liveWidth?: number;
  readonly liveHeight?: number;
  readonly liveStatus?: LiveStatus;
  readonly liveDetail?: string;
  readonly liveCount?: number;
}) {
  const context = usePlugin();

  // The host disposes panel contributions when the panel closes, so this is
  // where playback stops: a closed panel must not keep a timer alive. The clip
  // id keeps a late cleanup from stopping the timer of the clip that replaced
  // it.
  onCleanup(() => props.onDispose?.(props.clip.id));

  // Keymap layers are routed to the focused renderable, so a panel opened from
  // the prompt owns no keys until something focuses it: `escape` and `space`
  // silently do nothing and the panel has to be clicked first. Mounting a
  // panel means the user asked for it, so take focus on the way in.
  onMount(() => props.panel.focus());

  context.keymap.layer(() => ({
    commands: [
      { id: "media.panel.close", bind: "escape", run: () => props.panel.close() },
      { id: "media.panel.fullscreen", bind: "f", run: () => props.panel.toggleFullscreen() },
      { id: "media.panel.pause", bind: "space", run: () => props.togglePause() },
    ],
  }));

  const liveSize = () =>
    props.clip.live && (props.liveWidth ?? 0) > 0
      ? { width: props.liveWidth ?? 0, height: props.liveHeight ?? 0 }
      : { width: props.clip.width, height: props.clip.height };
  // Panel mode keeps the configured cell size. Fullscreen expands the image
  // to the panel width (the host reports it reactively, so toggling `f`
  // re-renders at the new size). The source frames stay at the extracted
  // resolution, so fullscreen upscales: bigger, with softer detail.
  const cells = () => panelCells(liveSize(), props.panel.presentation, props.panel.width);
  const total = () => props.clip.frames.length;
  const position = () => Math.min(props.index + 1, total());
  const name = () => clean(props.clip.source.split("/").pop() ?? props.clip.source);
  const frame = () =>
    props.clip.live
      ? (props.liveFrame ?? "")
      : (props.clip.frames[props.index] ?? props.clip.frames[0] ?? "");
  const count = () =>
    props.clip.live
      ? `${props.liveCount ?? 0} frames`
      : props.clip.truncated
        ? `${position()}/${total()} capped`
        : `${position()}/${total()}`;
  const liveState = () => {
    switch (props.liveStatus) {
      case "live":
        return "live";
      case "connecting":
        return "connecting…";
      case "reconnecting":
        return "reconnecting…";
      case "ended":
        return "ended";
      case "error":
        return `error${props.liveDetail ? `: ${clean(props.liveDetail)}` : ""}`;
      default:
        return "";
    }
  };
  const heading = () =>
    props.clip.live
      ? `${name()} · ${props.paused ? "paused" : liveState()} · ${count()} · space pause · f fullscreen · esc close`
      : `${name()} · ${props.paused ? "paused" : `${props.clip.fps} fps`} · ${count()} · space pause · f fullscreen · esc close`;

  return (
    <box flexDirection="column" alignItems="center">
      <text>{heading()}</text>
      <image
        source={frame()}
        fit="fit"
        protocol="auto"
        width={cells().width}
        height={cells().height}
      />
    </box>
  );
}

export default Plugin.define({
  id: PANEL,
  setup(context) {
    const options = normalizeOptions(context.options);
    const [clip, setClip] = createSignal<Clip>();
    const [index, setIndex] = createSignal(0);
    const [paused, setPaused] = createSignal(false);
    const [liveFrame, setLiveFrame] = createSignal("");
    const [liveSize, setLiveSize] = createSignal({ width: 0, height: 0 });
    const [liveStatus, setLiveStatus] = createSignal<LiveStatus>("connecting");
    const [liveDetail, setLiveDetail] = createSignal("");
    const [liveCount, setLiveCount] = createSignal(0);

    let ticker: ReturnType<typeof setInterval> | undefined;
    let stream: LiveStream | undefined;
    // Newest live frame seen, separate from the display signal so pause can
    // freeze the panel while the extractor keeps running underneath.
    let latestLiveFrame = "";
    let generation = 0;

    const togglePause = () => {
      const next = !paused();
      setPaused(next);
      // Resuming a live panel jumps to the newest frame received meanwhile.
      if (!next && stream && latestLiveFrame !== "") setLiveFrame(latestLiveFrame);
    };

    function stopTicker() {
      if (ticker) clearInterval(ticker);
      ticker = undefined;
    }

    function stopStream() {
      const active = stream;
      stream = undefined;
      // Fire and forget: close() resolves once ffmpeg exits, and a replaced
      // or closed clip must not block whatever opened next.
      void active?.close();
    }

    /** Stops playback only if the clip that asked for it is still the current one. */
    function stopClip(id: number) {
      if (id !== generation) return;
      stopTicker();
      stopStream();
    }

    function openPanel(): boolean {
      const opened = context.ui.panel.open(PANEL, { presentation: options.presentation });
      if (!opened) {
        stopTicker();
        stopStream();
        context.ui.toast.show({
          variant: "warning",
          title: "Media panel",
          message: "Open a session first: the panel only exists inside one.",
        });
      }
      return opened;
    }

    function play(next: Clip) {
      stopTicker();
      stopStream();
      generation = next.id;
      setClip(next);
      setIndex(0);
      setPaused(false);
      ticker = setInterval(() => {
        if (paused()) return;
        setIndex((current) => {
          const following = current + 1;
          if (following < next.frames.length) return following;
          return next.loop ? 0 : current;
        });
      }, 1000 / next.fps);
    }

    /**
     * Opens a live source without blocking: the extractor runs async, the
     * panel shows "connecting…" until the first frame, then the newest frame.
     * Pause is display-only here; the ring keeps dropping the oldest frames
     * underneath, so resuming shows what is live now, not what was paused.
     */
    function playLive(source: string): boolean {
      stopTicker();
      stopStream();
      const id = generation + 1;
      generation = id;
      latestLiveFrame = "";
      setLiveFrame("");
      setLiveSize({ width: 0, height: 0 });
      setLiveDetail("");
      setLiveCount(0);
      setPaused(false);
      setClip({
        id,
        source,
        frames: [],
        width: 0,
        height: 0,
        fps: options.fps,
        loop: false,
        truncated: false,
        live: true,
      });

      let next: LiveStream;
      try {
        next = new LiveStream(source, options, {
          onFrame: (frame) => {
            if (generation !== id) return;
            latestLiveFrame = frame.uri;
            setLiveSize({ width: frame.width, height: frame.height });
            setLiveCount(stream?.ring.count ?? 0);
            if (!paused()) setLiveFrame(frame.uri);
          },
          onStatus: (status, detail) => {
            if (generation !== id) return;
            setLiveStatus(status);
            setLiveDetail(detail ?? "");
          },
        });
      } catch (error) {
        context.ui.toast.show({
          variant: "error",
          title: "Media panel",
          message: clean(error instanceof Error ? error.message : String(error)),
          duration: 8000,
        });
        return false;
      }
      stream = next;
      next.start();

      return openPanel();
    }

    function show(source: string, live?: boolean): boolean {
      if (isLiveSource(source, live)) return playLive(source);
      let extracted: ReturnType<typeof extractFrames>;
      try {
        extracted = extractFrames(source, options);
      } catch (error) {
        context.ui.toast.show({
          variant: "error",
          title: "Media panel",
          message: clean(error instanceof Error ? error.message : String(error)),
          duration: 8000,
        });
        return false;
      }

      play({
        id: generation + 1,
        source,
        frames: extracted.frames,
        width: extracted.width,
        height: extracted.height,
        fps: options.fps,
        loop: options.loop,
        truncated: extracted.truncated,
        live: false,
      });

      return openPanel();
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "media.open",
          title: "Play a GIF or video in a panel",
          description: "Extracts frames with ffmpeg and loops them in the session panel.",
          group: "Media",
          palette: true,
          slash: { name: "media", aliases: ["anim"], arguments: true },
          run: (input) => {
            const trimmed = input?.trim() ?? "";
            const live = trimmed.startsWith("--live ")
              ? trimmed.slice("--live ".length).trim()
              : trimmed;
            if (live === "" || live === "--live") {
              void context.ui.dialog.alert({
                title: "Media panel",
                message:
                  "Pass a file path or URL, for example: /media /home/user/clip.mp4 — or /media --live http://camera.local/stream.mjpg for a live stream",
              });
              return;
            }
            open(live, trimmed.startsWith("--live "));
          },
        },
        {
          id: "media.close",
          title: "Close the media panel",
          group: "Media",
          palette: true,
          run: () => context.ui.panel.close(),
        },
      ],
    }));

    const unregister = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL ? clip() : undefined} keyed>
          {(active: Clip) => (
            <MediaPanel
              panel={panel}
              clip={active}
              index={index()}
              paused={paused()}
              togglePause={togglePause}
              onDispose={stopClip}
              liveFrame={liveFrame()}
              liveWidth={liveSize().width}
              liveHeight={liveSize().height}
              liveStatus={liveStatus()}
              liveDetail={liveDetail()}
              liveCount={liveCount()}
            />
          )}
        </Show>
      ),
    });

    // Remote control: the server part exposes `POST /api/rpc/media/open`, which
    // a client (script, agent, another plugin) can call. The panel itself is
    // unreachable from outside the TUI process, so the call arrives as an event
    // and this subscriber is what opens it.
    // Every open goes through the server: `open` below calls the RPC, the
    // server emits, and this subscriber renders. One path for the slash
    // command, the message marker and any external caller, and no shell in it.
    // If the server part is not loaded the call rejects and the local opener
    // runs instead, so a TUI-only install keeps working.
    const remote = context.client.rpc(Media);
    const stopOpen = remote.events.on("open", (event) => {
      const data = event.data as { source?: unknown; live?: unknown };
      if (typeof data.source === "string") {
        show(data.source, data.live === true ? true : undefined);
      }
    });

    function open(source: string, live = false): void {
      const call = remote.open;
      if (typeof call !== "function") {
        show(source, live || undefined);
        return;
      }
      const input = live ? { source, live: true } : { source };
      Promise.resolve(call(input)).catch(() => show(source, live || undefined));
    }

    // A marker in a finished message opens a clip without any shell command:
    // the client already receives session text, so the plugin is the one that
    // raises the request. `media-panel: /path/to/clip.mp4` on its own line;
    // `media-panel: --live <source>` opens a live source the same way.
    const marker = /(?:^|\n)[ \t]*media-panel:[ \t]*(--live[ \t]+)?(\S+)[ \t]*(?=\n|$)/;
    const stopMarker = context.data.on("session.text.ended", (event) => {
      // The event carries its payload under `data`.
      const text = (event as { data?: { text?: unknown } }).data?.text;
      if (typeof text !== "string") return;
      const match = marker.exec(text);
      if (match?.[2]) open(match[2], match[1] !== undefined);
    });

    return () => {
      stopTicker();
      stopStream();
      stopOpen();
      stopMarker();
      unregister();
    };
  },
});
