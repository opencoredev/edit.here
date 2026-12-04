import {
  canRedo,
  canUndo,
  clamp,
  CLIPBOARD_MISSING,
  commitVideoState,
  computeAudioGainAt,
  createHistory,
  createInitialVideoState,
  cropToPixels,
  allClipsMuted,
  effectiveSegmentMuted,
  effectiveSegmentSpeed,
  effectiveSegmentVolume,
  findSegmentAt,
  firstKeptTime,
  flipVideoX,
  formatDurationLabel,
  formatTimecode,
  correctFrameSeek,
  cutAtPlayhead,
  frameAt,
  frameStart,
  FULL_RECT,
  getActiveCrop,
  hasPictureAt,
  getExportRanges,
  getKeptVideoDuration,
  getOutputDuration,
  getRangesOutputDuration,
  hasSegmentOverrides,
  isFullRect,
  keepVideoTool,
  KEYBIND_CATALOG,
  lastKeptTime,
  matchKeybind,
  nextKeptTime,
  nextShuttle,
  orientedFrameSize,
  restoreVideoDocumentState,
  planVideoExport,
  previousKeptTime,
  redoHistory,
  restoreAllVideoSegments,
  rotateVideoCw,
  setVideoCropAspect,
  setVideoExportFormatEverywhere,
  setVideoFade,
  setVideoInPoint,
  toggleTargetMuted,
  setSegmentSpeed,
  setSegmentVolume,
  setVideoOutPoint,
  SHUTTLE_PAUSED,
  sourceToOutputTime,
  splitVideoAtTime,
  startFrameSeek,
  stepFrameTime,
  toggleDeleteVideoSegment,
  toggleVideoCrop,
  toggleVideoTool,
  trimPreviewTime,
  undoHistory,
  VIDEO_CROP_ASPECTS,
  VIDEO_FADE_PRESETS,
  VIDEO_SPEED_PRESETS,
  videoExportFileName,
  videoFrameFileName,
  videoSegmentsEqual,
  type FrameSeek,
  type FrameSize,
  type KeybindAction,
  type NormalizedRect,
  type ShuttleKey,
  type ShuttleState,
  type VideoAdjustTarget,
  type VideoCropAspect,
  type VideoDocumentState,
  type VideoExportFormat,
  type VideoHistory,
  type VideoSegment,
  type VideoTool,
} from "@edit-here/core";
import {
  ArrowLeftToLineIcon,
  ArrowRightToLineIcon,
  Backward01Icon,
  Cancel01Icon,
  CropIcon,
  Delete02Icon,
  FastForwardIcon,
  FlipHorizontalIcon,
  GaugeIcon,
  Loading03Icon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PreviousIcon,
  RotateClockwiseIcon,
  RotateLeft01Icon,
  ScissorIcon,
  SecondBracketIcon,
  Tick02Icon,
  VolumeHighIcon,
  VolumeOffIcon,
} from "@hugeicons/core-free-icons";
import { Icon, type IconSvgElement } from "../../components/Icon";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import {
  DockBar,
  DockDivider,
  TrayRow,
  EditorFrame,
  TrayGroup,
  PhoneScroller,
} from "../../components/EditorFrame";
import { Progress } from "../../components/graphical/index";
import { HintButton } from "../../components/HintButton";
import { numberedHint } from "../../lib/tool-keys";
import {
  detectPlatform,
  isEditableTarget,
  isTouchPrimary,
  type Platform,
} from "../../lib/platform";
import { usePersist } from "../../lib/use-persist";
import { useObjectUrl } from "../../lib/use-object-url";
import { useIsNarrow } from "../../lib/use-is-narrow";
import { restoreNotice, useRestoreNotice } from "../restore-notice";
import type { EditorCommonProps, EditorToolbarActions, ExportedFile } from "../types";
import { InlineSlider, Segmented } from "../image/controls";
import { CropOverlay } from "./CropOverlay";
import { downloadBlob, exportVideo } from "./export-video";
import {
  createPlayheadStore,
  usePlayhead,
  usePlayheadSelector,
  type PlayheadStore,
} from "./playhead";
import { capturedPngAction } from "../../lib/png-fallback";
import { encodeFramePng, frameReadyToCopy, writeFrameToClipboard } from "./copy-frame";
import { attachPreviewAudio, releasePreviewAudio, setPreviewGain } from "./preview-audio";
import { probeVideo, type ProbeResult, type VideoProbe } from "./probe";
import { createSeeker, type Seeker } from "./seeker";
import { Timeline, type ScrubPhase, type TrimBounds, type TrimEdge } from "./Timeline";
import { untilAborted } from "../../lib/abortable";
import { randomId } from "../../lib/new-id";
import { trackEvent } from "../../lib/analytics";

type ProbeState = { readonly kind: "loading" } | ProbeResult;

/** Loads the file with mediabunny, then mounts the workspace or explains why it can't. */
export function VideoEditor(props: EditorCommonProps) {
  const { file, onRegisterActions, onMediaError } = props;
  const [probe, setProbe] = useState<ProbeState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    let ready: VideoProbe | null = null;
    void probeVideo(file).then((result) => {
      if (cancelled) {
        if (result.kind === "ready") result.probe.input.dispose();
        return;
      }
      if (result.kind === "ready") ready = result.probe;
      setProbe(result);
    });
    return () => {
      cancelled = true;
      ready?.input.dispose();
    };
  }, [file]);

  useEffect(() => {
    if (probe.kind === "loading") onRegisterActions({ busy: true });
    else if (probe.kind === "unsupported") onRegisterActions({});
  }, [probe.kind, onRegisterActions]);

  const failure = probe.kind === "unsupported" ? probe.message : null;
  useEffect(() => {
    if (failure !== null) onMediaError?.(failure);
  }, [failure, onMediaError]);

  switch (probe.kind) {
    case "loading":
      return (
        <div
          role="status"
          className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-ink-muted"
        >
          <Icon icon={Loading03Icon} className="size-4 animate-spin" />
          Reading video…
        </div>
      );
    case "unsupported":
      // The shell closes the editor and shows why on Home.
      return null;
    case "ready":
      return <VideoWorkspace {...props} probe={probe.probe} />;
    default: {
      const _exhaustive: never = probe;
      return _exhaustive;
    }
  }
}

// ---------------------------------------------------------------------------------------------

const FORMAT_LABELS: Readonly<Record<VideoExportFormat, string>> = { mp4: "MP4", webm: "WebM" };
const VIDEO_FORMATS: readonly VideoExportFormat[] = ["mp4", "webm"];

const TRAY_LABELS: Readonly<Record<VideoTool, string>> = {
  none: "Options",
  trim: "Trim options",
  crop: "Crop and transform options",
  speed: "Speed options",
  audio: "Audio options",
};

const SPEED_OPTIONS = VIDEO_SPEED_PRESETS.map((speed) => ({
  value: String(speed),
  label: `${speed}×`,
}));
const FADE_OPTIONS = VIDEO_FADE_PRESETS.map((seconds) => ({
  value: String(seconds),
  label: seconds === 0 ? "Off" : `${seconds}s`,
}));
const ASPECT_OPTIONS = VIDEO_CROP_ASPECTS.map((aspect) => ({
  value: aspect,
  label: aspect === "free" ? "Free" : aspect,
}));

/** Which clips the speed and audio trays change: the one under the playhead, or every clip. */
type AdjustScope = "clip" | "all";
const isAdjustScope = (value: unknown): value is AdjustScope => value === "clip" || value === "all";
const ALL_CLIPS: VideoAdjustTarget = { kind: "all" };
/** The speed control's value while clips differ under "All": no preset is pressed. */
const MIXED = "mixed";

const isSpeedOption = (value: unknown): value is string =>
  SPEED_OPTIONS.some((option) => option.value === value);
const isFadeOption = (value: unknown): value is string =>
  FADE_OPTIONS.some((option) => option.value === value);
const isAspect = (value: unknown): value is VideoCropAspect =>
  VIDEO_CROP_ASPECTS.some((aspect) => aspect === value);

/** Compact segmented control for the options tray (no wrapping, sized to its labels). */
const SEGMENTED_CLASS = "flex flex-nowrap";
const SEGMENT_ITEM_CLASS = "px-2.5 max-sm:min-h-9";

function comboFor(action: KeybindAction): string {
  return KEYBIND_CATALOG[action].keys[0];
}

/** Fits a box of `aspect` (width / height) inside the element's content box. */
function useFittedSize(ref: RefObject<HTMLElement | null>, aspect: number): FrameSize {
  const [size, setSize] = useState<FrameSize>({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry === undefined) return;
      const { width, height } = entry.contentRect;
      const fitWidth = Math.min(width, height * aspect);
      setSize({ width: Math.floor(fitWidth), height: Math.floor(fitWidth / aspect) });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, aspect]);
  return size;
}

/** The kept span the trim handles sit on, or null when every segment is cut. */
function trimBoundsOf(segments: readonly VideoSegment[]): TrimBounds | null {
  const start = firstKeptTime(segments);
  const end = lastKeptTime(segments);
  return start === null || end === null ? null : { in: start, out: end };
}

type WorkspaceProps = EditorCommonProps & { readonly probe: VideoProbe };

function VideoWorkspace({
  file,
  meta,
  onStatus,
  onRegisterActions,
  probe,
  initialState,
  onPersistState,
}: WorkspaceProps) {
  const url = useObjectUrl(file);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // Effects that wire the element (audio graph, pitch) re-run when it mounts or changes.
  const [videoElement, setVideoElement] = useState<HTMLVideoElement | null>(null);
  const attachVideo = useCallback((element: HTMLVideoElement | null) => {
    // Pitch follows speed, as it does in the export (which resamples the audio).
    if (element !== null) element.preservesPitch = false;
    videoRef.current = element;
    setVideoElement(element);
  }, []);
  const stageRef = useRef<HTMLDivElement>(null);
  const [platform] = useState<Platform>(detectPlatform);
  const [playhead] = useState(() => createPlayheadStore(0));
  const [restore] = useState(() => {
    const fresh: VideoDocumentState = {
      ...createInitialVideoState(probe.duration),
      exportFormat: probe.defaultExportFormat,
    };
    // A project saved before its first edit stores null.
    if (initialState === undefined || initialState === null) return { state: fresh, notice: null };
    const restored = restoreVideoDocumentState(initialState, fresh);
    return { state: restored?.state ?? fresh, notice: restoreNotice(restored) };
  });
  const [history, setHistory] = useState<VideoHistory>(() => createHistory(restore.state));
  useRestoreNotice(restore.notice, onStatus);
  usePersist(
    history.present,
    onPersistState === undefined ? undefined : (state) => onPersistState({ state }),
  );
  const [shuttle, setShuttle] = useState<ShuttleState>(SHUTTLE_PAUSED);
  const [draftCrop, setDraftCrop] = useState<NormalizedRect | null>(null);
  const [draftTrim, setDraftTrim] = useState<{ edge: TrimEdge; time: number } | null>(null);
  /** A volume drag in progress and the clips it changes; committed when the drag ends. */
  const [draftVolume, setDraftVolume] = useState<{
    readonly value: number;
    readonly target: VideoAdjustTarget;
  } | null>(null);
  /** The scope the user picked; null until they pick one (then "clip" while there are clips). */
  const [scopePick, setScopePick] = useState<AdjustScope | null>(null);
  const [exportProgress, setExportProgress] = useState<number | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);

  const doc = history.present;
  const { duration, frameRate: fps, frames } = probe;
  const frame = useMemo<FrameSize>(() => ({ width: probe.width, height: probe.height }), [probe]);
  // Crops live in the turned frame: what the viewer sees, before cropping.
  const oriented = orientedFrameSize(frame, doc.rotation);
  const quarterTurn = doc.rotation === 90 || doc.rotation === 270;
  const narrow = useIsNarrow();
  const cropShown = doc.tool === "crop" && doc.cropEnabled;
  // Outside the crop tool the stage previews the export: only the cropped region, at its aspect.
  const previewCrop = cropShown ? null : getActiveCrop(doc);
  const previewAspect =
    previewCrop === null
      ? oriented.width / oriented.height
      : (previewCrop.width * oriented.width) / (previewCrop.height * oriented.height);
  const box = useFittedSize(stageRef, previewAspect);
  const exporting = exportProgress !== null;

  const docRef = useRef(doc);

  // --- per-clip scope: the clip under the playhead ------------------------------------------
  const activeId = usePlayheadSelector(
    playhead,
    (time) => findSegmentAt(doc.segments, time)?.id ?? null,
  );
  const activeIndex = doc.segments.findIndex((s) => s.id === activeId);
  const activeSegment = doc.segments[activeIndex];
  const multiClip = doc.segments.length > 1;
  const scope: AdjustScope = multiClip ? (scopePick ?? "clip") : "all";
  const adjustTarget = useMemo<VideoAdjustTarget>(
    () => (scope === "clip" && activeId !== null ? { kind: "segment", id: activeId } : ALL_CLIPS),
    [scope, activeId],
  );
  const adjustTargetRef = useRef(adjustTarget);

  // Every write to the element's time goes through the seeker, which holds the latest time the
  // user wants until it lands, whether playback runs or not (see `seeker.ts`).
  const seekerRef = useRef<Seeker | null>(null);
  /**
   * A frame-accurate seek in flight: the frame wanted, whether its seek has landed, and how many
   * frames the video had presented when it was asked for.
   */
  const frameSeekRef = useRef<{
    readonly seek: FrameSeek;
    readonly presentedBefore: number;
    readonly landed: boolean;
  } | null>(null);
  /** Frames the video has presented, counted to tell a frame shown after a seek from older ones. */
  const presentedCountRef = useRef(0);
  useEffect(() => {
    if (videoElement === null) return;
    let presented: { readonly mediaTime: number; readonly count: number } | null = null;
    // Once the seek has landed and its frame is on screen, check it is the frame asked for and
    // seek again inside that frame when the browser showed a neighbour.
    const check = () => {
      const pending = frameSeekRef.current;
      if (pending === null || !pending.landed || !videoElement.paused) return;
      if (presented === null || presented.count <= pending.presentedBefore) return;
      const next = correctFrameSeek({ frames, seek: pending.seek, presented: presented.mediaTime });
      if (next === null) {
        frameSeekRef.current = null;
        return;
      }
      frameSeekRef.current = {
        seek: next,
        presentedBefore: presentedCountRef.current,
        landed: false,
      };
      seeker.seek(next.time);
      playhead.set(next.time);
    };
    const seeker = createSeeker(videoElement, (time) => {
      playhead.set(time);
      const pending = frameSeekRef.current;
      if (pending === null || pending.landed) return;
      frameSeekRef.current = { ...pending, landed: true };
      check();
    });
    seekerRef.current = seeker;
    let callback = 0;
    const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
      presentedCountRef.current += 1;
      presented = { mediaTime: metadata.mediaTime, count: presentedCountRef.current };
      check();
      callback = videoElement.requestVideoFrameCallback(onFrame);
    };
    const watchesFrames = "requestVideoFrameCallback" in videoElement;
    if (watchesFrames) callback = videoElement.requestVideoFrameCallback(onFrame);
    return () => {
      if (watchesFrames) videoElement.cancelVideoFrameCallback(callback);
      seeker.dispose();
      if (seekerRef.current === seeker) seekerRef.current = null;
    };
  }, [videoElement, playhead, frames]);

  const commit = useCallback((update: (state: VideoDocumentState) => VideoDocumentState) => {
    setHistory((h) => commitVideoState(h, update(h.present)));
  }, []);

  /** Seeks to exactly `time`, for callers that already picked a time inside a kept frame. */
  const seekExact = useCallback(
    (time: number) => {
      const t = clamp(time, 0, duration);
      frameSeekRef.current = null;
      seekerRef.current?.seek(t);
      playhead.set(t);
    },
    [duration, playhead],
  );

  /**
   * Seeks to the middle of the frame at `time` so the browser shows exactly that frame, staying
   * inside `within` (a kept clip) when only part of the frame is kept.
   */
  const seek = useCallback(
    (time: number, within?: { readonly start: number; readonly end: number }) => {
      // Before the first picture or past the last (audio that runs longer) there is no frame to aim at.
      if (!hasPictureAt(frames, time)) {
        seekExact(time);
        return;
      }
      const target = startFrameSeek({ frames, index: frameAt(frames, time), within });
      seekExact(target.time);
      frameSeekRef.current = {
        seek: target,
        presentedBefore: presentedCountRef.current,
        landed: false,
      };
    },
    [frames, seekExact],
  );

  // --- live audio: each clip's volume and mute, and the fades, follow the playhead -----------
  // A volume drag previews on the clips it will change before it is committed.
  const audioDoc = useMemo(
    () =>
      draftVolume === null ? doc : setSegmentVolume(doc, draftVolume.target, draftVolume.value),
    [doc, draftVolume],
  );
  const applyGain = useRef<() => void>(() => {});
  useEffect(() => {
    const video = videoElement;
    if (video === null) return;
    const ranges = getExportRanges(audioDoc);
    const outputDuration = getRangesOutputDuration(ranges);
    const apply = () => {
      const time = playhead.get();
      const segment = findSegmentAt(audioDoc.segments, time);
      const output = sourceToOutputTime(ranges, time);
      setPreviewGain(
        video,
        computeAudioGainAt({
          outputTime: output ?? 0,
          outputDuration,
          volume:
            segment === undefined ? audioDoc.volume : effectiveSegmentVolume(segment, audioDoc),
          muted: segment === undefined ? audioDoc.muted : effectiveSegmentMuted(segment, audioDoc),
          fadeIn: audioDoc.fadeIn,
          fadeOut: audioDoc.fadeOut,
        }),
      );
    };
    applyGain.current = apply;
    apply();
    return playhead.subscribe(apply);
  }, [videoElement, playhead, audioDoc]);

  // Closing the video stops its audio graph; no AudioContext keeps running after the editor.
  useEffect(() => {
    if (videoElement === null) return;
    return () => releasePreviewAudio(videoElement);
  }, [videoElement]);

  /** Routes the element through Web Audio on the first play, inside the user's gesture. */
  const wakeAudio = useCallback(() => {
    const video = videoRef.current;
    if (video === null) return;
    attachPreviewAudio(video);
    applyGain.current();
  }, []);

  // --- playback: native forward play, manual reverse, deleted segments skipped ---------------
  useEffect(() => {
    const video = videoRef.current;
    const seeker = seekerRef.current;
    if (video === null || seeker === null) return;
    // Pausing only ends playback's hold on the time (the cleanup below): a target the user
    // queued behind the running seek, before or during playback, still lands.
    if (shuttle.kind === "paused") {
      video.pause();
      video.playbackRate = 1;
      return;
    }
    // Playback owns the time now; a frame seek still checking its frame must not take it back
    // (reverse playback keeps the element paused, so the check can't tell on its own).
    frameSeekRef.current = null;
    // Playback starts from the time the user last asked for, which the element may not show yet.
    const current = seeker.play();
    const segments = (): readonly VideoSegment[] => docRef.current.segments;
    /** The speed of the clip at `time`, so playback speeds up and slows down clip by clip. */
    const clipSpeed = (time: number): number => {
      const segment = findSegmentAt(segments(), time);
      return segment === undefined
        ? docRef.current.speed
        : effectiveSegmentSpeed(segment, docRef.current);
    };
    let raf = 0;
    const stop = (at: number) => {
      video.pause();
      if (seeker.end(at)) playhead.set(at);
      setShuttle(SHUTTLE_PAUSED);
    };

    if (shuttle.direction === "forward") {
      // From the last picture, or the end of audio that runs past it, play from the start. A last
      // frame that lasts longer than one frame period plays out first.
      const end =
        frames.end < duration - 1e-3
          ? duration - 1e-3
          : Math.max(frameStart(frames, frames.starts.length - 1), frames.end - 1 / fps);
      const from = current >= end ? 0 : current;
      const start = nextKeptTime(segments(), from) ?? firstKeptTime(segments());
      if (start === null) {
        // Nothing plays; a queued target still lands.
        seeker.stop();
        setShuttle(SHUTTLE_PAUSED);
        onStatus("Every segment is cut. Press X on one to restore it.", "info");
        return;
      }
      // Native playback runs from `start`, so it replaces a queued target now; a start within a
      // millisecond of the element's time leaves the element where it is.
      seeker.jump(Math.abs(start - video.currentTime) > 1e-3 ? start : video.currentTime);
      const rateAt = (time: number) => clamp(shuttle.speed * clipSpeed(time), 0.25, 16);
      video.playbackRate = rateAt(start);
      video.play().catch(() => setShuttle(SHUTTLE_PAUSED));
      const tick = () => {
        const t = video.currentTime;
        const next = nextKeptTime(segments(), t);
        if (next === null || video.ended) {
          stop(Math.min(t, lastKeptTime(segments()) ?? t));
          return;
        }
        if (next > t + 1e-3) seeker.jump(next);
        // Crossing into a clip with its own speed changes the rate on this frame.
        const rate = rateAt(next);
        if (video.playbackRate !== rate) video.playbackRate = rate;
        playhead.set(next);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    } else {
      video.pause();
      let t = current;
      const head = firstKeptTime(segments());
      if (head !== null && t <= head + 1e-3) t = lastKeptTime(segments()) ?? t;
      let last = performance.now();
      const speed = shuttle.speed;
      const tick = (now: number) => {
        const dt = (now - last) / 1000;
        last = now;
        const previous = previousKeptTime(segments(), t - dt * speed * clipSpeed(t));
        if (previous === null) {
          stop(firstKeptTime(segments()) ?? 0);
          return;
        }
        t = previous;
        // Reverse "playback" is a stream of seeks; the seeker drops a frame while the last is
        // still decoding or the user's queued target has yet to land.
        seeker.frame(t);
        playhead.set(t);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }
    return () => {
      cancelAnimationFrame(raf);
      seeker.stop();
    };
  }, [shuttle, frames, fps, duration, playhead, onStatus]);

  // --- commands -------------------------------------------------------------------------------
  const commands = useMemo(() => {
    const cropFrame = (s: VideoDocumentState) => orientedFrameSize(frame, s.rotation);
    const setSegments = (next: readonly VideoSegment[]) =>
      commit((s) => (videoSegmentsEqual(s.segments, next) ? s : { ...s, segments: next }));
    /** Applies an edit at `time`, or says why it changed nothing. */
    const editAt = (edit: typeof splitVideoAtTime, time: number, unchanged: string) => {
      const { segments } = docRef.current;
      const next = edit({ segments, time, newId: randomId() });
      if (videoSegmentsEqual(next, segments)) onStatus(unchanged, "info");
      else setSegments(next);
    };
    return {
      togglePlay: () => {
        wakeAudio();
        setShuttle((s) =>
          s.kind === "paused"
            ? { kind: "playing", direction: "forward", speed: 1 }
            : SHUTTLE_PAUSED,
        );
      },
      shuttle: (key: ShuttleKey) => {
        if (key !== "k") wakeAudio();
        setShuttle((s) => nextShuttle(s, key));
      },
      step: (direction: 1 | -1) => {
        setShuttle(SHUTTLE_PAUSED);
        seek(stepFrameTime({ frames, time: playhead.get(), direction, duration }));
      },
      split: () =>
        editAt(
          splitVideoAtTime,
          cutAtPlayhead({ frames, time: playhead.get(), edge: "start" }),
          "Move playhead inside a clip to split",
        ),
      cut: () => {
        const target = findSegmentAt(docRef.current.segments, playhead.get());
        if (target === undefined) return;
        setSegments(toggleDeleteVideoSegment(docRef.current.segments, target.id));
      },
      toggleSegment: (id: string) =>
        setSegments(toggleDeleteVideoSegment(docRef.current.segments, id)),
      inPoint: () => {
        const time = cutAtPlayhead({ frames, time: playhead.get(), edge: "start" });
        editAt(
          setVideoInPoint,
          time,
          duration - time < 0.1
            ? "Move the playhead earlier to set an in point"
            : "The in point is already here",
        );
      },
      outPoint: () => {
        // The out point keeps the frame under the playhead, or cuts at it where no picture shows.
        const time = Math.min(
          duration,
          cutAtPlayhead({ frames, time: playhead.get(), edge: "end" }),
        );
        editAt(
          setVideoOutPoint,
          time,
          time < 0.1
            ? "Move the playhead later to set an out point"
            : "The out point is already here",
        );
      },
      resetTrim: () => setSegments(restoreAllVideoSegments(docRef.current.segments)),
      toggleTool: (tool: Exclude<VideoTool, "none">) => {
        trackEvent("tool_used", { kind: "video", tool });
        if (tool !== "crop") {
          commit((s) => toggleVideoTool(s, tool));
          return;
        }
        commit((s) => {
          if (s.tool === "crop") return { ...s, tool: "none" };
          return s.cropEnabled
            ? { ...s, tool: "crop" }
            : toggleVideoCrop({ state: s, frame: cropFrame(s) });
        });
      },
      closeTool: () => commit((s) => (s.tool === "none" ? s : { ...s, tool: "none" })),
      toggleMute: () =>
        commit((s) => {
          // The tray's scope applies while the audio tray is open; M elsewhere mutes everything.
          // The press does what the button says: on "All", mixed clips read "Mute" and mute all.
          return toggleTargetMuted(s, s.tool === "audio" ? adjustTargetRef.current : ALL_CLIPS);
        }),
      rotate: () => commit(rotateVideoCw),
      flip: () => commit(flipVideoX),
      removeCrop: () => commit((s) => ({ ...s, crop: FULL_RECT, cropAspect: "free" })),
      setAspect: (next: VideoCropAspect) =>
        commit((s) => setVideoCropAspect({ state: s, aspect: next, frame: cropFrame(s) })),
      setFormat: (format: VideoExportFormat) =>
        commit((s) => (s.exportFormat === format ? s : { ...s, exportFormat: format })),
      setCrop: (rect: NormalizedRect) => commit((s) => ({ ...s, crop: rect })),
      setSpeed: (speed: number) =>
        commit((s) => setSegmentSpeed(s, adjustTargetRef.current, speed)),
      setFade: (edge: "in" | "out", seconds: number) =>
        commit((s) => setVideoFade(s, edge, seconds)),
    };
  }, [commit, seek, playhead, frames, duration, frame, onStatus, wakeAudio]);

  const onScrub = useCallback(
    (time: number, phase: ScrubPhase) => {
      if (phase === "start") setShuttle(SHUTTLE_PAUSED);
      seek(time);
    },
    [seek],
  );

  const onTrim = useCallback(
    (edge: TrimEdge, raw: number, phase: ScrubPhase) => {
      if (phase === "start") setShuttle(SHUTTLE_PAUSED);
      // The timeline hands over frame-snapped times that keep the shortest span (`snapTrimEdge`).
      const time = clamp(raw, 0, duration);
      const next = (edge === "in" ? setVideoInPoint : setVideoOutPoint)({
        segments: docRef.current.segments,
        time,
        newId: phase === "end" ? randomId() : "draft-trim",
      });
      // Show the first kept frame for the in point and the last kept frame for the out point,
      // while held as on release. A trim that ends inside a cut lands past it, so this is the kept
      // frame at the edge it lands on; `seek` would re-center onto a frame that can sit in a
      // neighbouring cut.
      const preview = trimPreviewTime({ edge, segments: next, fps, duration, frames });
      seek(preview, findSegmentAt(next, preview));
      if (phase !== "end") {
        setDraftTrim({ edge, time });
        return;
      }
      setDraftTrim(null);
      commit((s) => (videoSegmentsEqual(s.segments, next) ? s : { ...s, segments: next }));
    },
    [commit, seek, fps, duration, frames],
  );

  const onCropChange = useCallback(
    (rect: NormalizedRect, done: boolean) => {
      setDraftCrop(done ? null : rect);
      if (done) commands.setCrop(rect);
    },
    [commands],
  );

  // --- copy and export --------------------------------------------------------------------------
  /** Resolves once the frame is on the clipboard; rejects (after its toast) when it isn't. */
  const copyFrame = (signal: AbortSignal, handOff: () => void): Promise<void> | undefined => {
    const video = videoRef.current;
    if (video === null || !frameReadyToCopy(video)) {
      onStatus("The video isn't ready to copy yet.", "error");
      return;
    }
    // Pass the PNG as a promise so Safari keeps the user gesture while it encodes.
    const png = encodeFramePng(video, docRef.current);
    if (png === null) {
      onStatus("This browser can't copy images to the clipboard.", "error");
      return;
    }
    const fallback = capturedPngAction({
      png,
      encodeAgain: null,
      save: (blob) => downloadBlob(blob, videoFrameFileName(meta.name)),
      onFailed: () => onStatus("The frame couldn't be saved as a PNG.", "error"),
    });
    if (typeof ClipboardItem === "undefined" || navigator.clipboard?.write === undefined) {
      onStatus(CLIPBOARD_MISSING, "error", fallback);
      return;
    }
    return writeFrameToClipboard({
      png,
      clipboard: navigator.clipboard,
      toItem: (data) => new ClipboardItem({ "image/png": data }),
      fallback,
      onStatus,
      signal,
      onHandOff: handOff,
    });
  };

  const exportFile = async (
    requested: string | undefined,
    signal: AbortSignal,
  ): Promise<ExportedFile> => {
    const state = docRef.current;
    const exportFormat = VIDEO_FORMATS.find((f) => f === requested) ?? state.exportFormat;
    const plan = planVideoExport({ state: { ...state, exportFormat }, frame });
    if (plan.kind === "empty") throw new Error("Every segment is cut. Restore one to export.");
    setShuttle(SHUTTLE_PAUSED);
    setExportProgress(0);
    // The export decodes the file again. Emptying the preview first frees its decoder and frames
    // (hundreds of MB for a 4K clip), so the two never sit in memory together and a phone's tab
    // stays under its limit. The preview loads again on the playhead when the export ends.
    const preview = videoRef.current;
    preview?.removeAttribute("src");
    preview?.load();
    try {
      const result = await untilAborted(
        exportVideo({
          file,
          plan,
          sourceCodec: probe.videoCodec,
          sourceAudio: probe.sourceAudio,
          width: probe.width,
          height: probe.height,
          frameRate: probe.frameRate,
          frames,
          keyHints: !narrow && !isTouchPrimary(),
          // A cancelled export's last progress would bring the overlay back.
          onProgress: (fraction) => {
            if (!signal.aborted) setExportProgress(fraction);
          },
          signal,
        }),
        signal,
      );
      const fileName = videoExportFileName(meta.name, result.format);
      downloadBlob(result.blob, fileName);
      // The format written (WebM in place of MP4, or one asked for by name) becomes the selection,
      // so Export names what it writes. It is a setting, not an edit: undo and redo keep every
      // real edit around it.
      const written = result.format;
      if (written !== state.exportFormat) {
        setHistory((h) => setVideoExportFormatEverywhere(h, written));
      }
      // After the shell's success toast, so the warning is the one left on screen.
      for (const warning of result.warnings) window.setTimeout(() => onStatus(warning, "info"), 0);
      return { fileName, format: written, note: result.notice };
    } finally {
      // The controls stay locked until the preview is back on the playhead, so an early Play
      // can't start it from zero.
      if (preview !== null && preview.isConnected && url !== null) {
        let restored = false;
        const unlock = () => {
          if (restored) return;
          restored = true;
          preview.removeEventListener("loadedmetadata", unlock);
          preview.removeEventListener("error", unlock);
          if (preview.error === null) seekExact(playhead.get());
          setExportProgress(null);
        };
        preview.addEventListener("loadedmetadata", unlock, { once: true });
        preview.addEventListener("error", unlock, { once: true });
        preview.src = url;
      } else {
        setExportProgress(null);
      }
    }
  };

  // Header actions and keys read this render through refs, so registering doesn't loop through
  // the shell.
  const latest = useRef({ copyFrame, exportFile, commands, exporting });
  useLayoutEffect(() => {
    docRef.current = doc;
    adjustTargetRef.current = adjustTarget;
    latest.current = { copyFrame, exportFile, commands, exporting };
  });
  const stableActions = useMemo(
    () => ({
      copy: (signal: AbortSignal, handOff: () => void) => latest.current.copyFrame(signal, handOff),
      exportFile: (format: string | undefined, signal: AbortSignal) =>
        latest.current.exportFile(format, signal),
      undo: () => setHistory((h) => keepVideoTool(h, undoHistory(h))),
      redo: () => setHistory((h) => keepVideoTool(h, redoHistory(h))),
    }),
    [],
  );
  const undoable = canUndo(history);
  const redoable = canRedo(history);
  const exportFormats = useMemo(
    () => ({
      options: VIDEO_FORMATS.map((format) => ({ id: format, label: FORMAT_LABELS[format] })),
      selected: doc.exportFormat,
      onSelect: (id: string) => {
        const format = VIDEO_FORMATS.find((f) => f === id);
        if (format !== undefined) commands.setFormat(format);
      },
    }),
    [doc.exportFormat, commands],
  );
  useEffect(() => {
    const actions: EditorToolbarActions = {
      ...stableActions,
      canUndo: undoable,
      canRedo: redoable,
      exportLabel: `Export ${FORMAT_LABELS[doc.exportFormat]}`,
      exportFormats,
      copyLabel: "Copy frame",
      busy: exporting,
    };
    onRegisterActions(actions);
  }, [
    onRegisterActions,
    stableActions,
    undoable,
    redoable,
    doc.exportFormat,
    exportFormats,
    exporting,
  ]);

  // --- keyboard ---------------------------------------------------------------------------------
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isEditableTarget(event.target)) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"]') !== null)
        return;
      const action = matchKeybind(event, "video");
      if (action === "global.escape" && docRef.current.tool !== "none") {
        event.preventDefault();
        latest.current.commands.closeTool();
        return;
      }
      if (action === null || action === "video.cropNudge" || !action.startsWith("video.")) return;
      const { commands: c, exporting: busy } = latest.current;
      event.preventDefault();
      const repeatable = action === "video.stepBack" || action === "video.stepForward";
      if (busy || (event.repeat && !repeatable)) return;
      const run: Partial<Record<KeybindAction, () => void>> = {
        "video.playPause": c.togglePlay,
        "video.split": c.split,
        "video.cutSegment": c.cut,
        "video.trimTool": () => c.toggleTool("trim"),
        "video.inPoint": c.inPoint,
        "video.outPoint": c.outPoint,
        "video.cropToggle": () => c.toggleTool("crop"),
        "video.speedTool": () => c.toggleTool("speed"),
        "video.audioTool": () => c.toggleTool("audio"),
        "video.mute": c.toggleMute,
        "video.rotate": c.rotate,
        "video.flip": c.flip,
        "video.shuttleBack": () => c.shuttle("j"),
        "video.shuttlePause": () => c.shuttle("k"),
        "video.shuttleForward": () => c.shuttle("l"),
        "video.stepBack": () => c.step(-1),
        "video.stepForward": () => c.step(1),
      };
      run[action]?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // --- render -----------------------------------------------------------------------------------
  const cropRect = draftCrop ?? doc.crop;
  const cropPixels = cropToPixels({ rect: cropRect, frame: oriented });

  const progressPercent = exportProgress === null ? 0 : Math.round(exportProgress * 100);
  const shownSegments = useMemo(() => {
    if (draftTrim === null) return doc.segments;
    const edit = draftTrim.edge === "in" ? setVideoInPoint : setVideoOutPoint;
    return edit({ segments: doc.segments, time: draftTrim.time, newId: "draft-trim" });
  }, [doc.segments, draftTrim]);
  const trimBounds = trimBoundsOf(shownSegments);
  // Readouts follow a handle while it is dragged.
  const keptDuration = getKeptVideoDuration(shownSegments);
  const outputDuration = getOutputDuration({ segments: shownSegments, speed: doc.speed });
  // What the speed and audio trays show: the clip under the playhead, or the whole video.
  const scopedSegment = scope === "clip" ? activeSegment : undefined;
  const shownSpeed =
    scopedSegment === undefined ? doc.speed : effectiveSegmentSpeed(scopedSegment, doc);
  const shownMuted =
    scopedSegment === undefined ? allClipsMuted(doc) : effectiveSegmentMuted(scopedSegment, doc);
  const shownVolume =
    draftVolume?.value ??
    (scopedSegment === undefined ? doc.volume : effectiveSegmentVolume(scopedSegment, doc));
  const adjustedClips = doc.segments.filter((s) => !s.deleted && hasSegmentOverrides(s)).length;
  const clipLabel = `Clip ${activeIndex + 1}`;

  // The dock and transport skip re-rendering on drags (trim, volume) that don't change them.
  const allMuted = allClipsMuted(doc);
  const bar = useMemo(() => {
    const toolButton = (args: {
      tool: Exclude<VideoTool, "none">;
      action: KeybindAction;
      label: string;
      mobileLabel?: string;
      icon: IconSvgElement;
    }) => {
      const open = doc.tool === args.tool;
      return (
        <HintButton
          label={open ? `Close ${args.label.toLowerCase()}` : args.label}
          mobileLabel={args.mobileLabel ?? args.label}
          icon={<Icon icon={args.icon} className="size-4" />}
          {...numberedHint(args.action)}
          platform={platform}
          pressed={open}
          variant={open ? "secondary" : "ghost"}
          disabled={exporting}
          onClick={() => commands.toggleTool(args.tool)}
        />
      );
    };
    return (
      <DockBar label="Video tools">
        <HintButton
          label="Split at playhead"
          mobileLabel="Split"
          icon={<Icon icon={ScissorIcon} className="size-4" />}
          {...numberedHint("video.split")}
          platform={platform}
          disabled={exporting}
          onClick={commands.split}
        />
        <CutButton
          store={playhead}
          segments={doc.segments}
          platform={platform}
          disabled={exporting}
          onClick={commands.cut}
        />
        <DockDivider />
        {toolButton({
          tool: "trim",
          action: "video.trimTool",
          label: "Trim",
          icon: SecondBracketIcon,
        })}
        {toolButton({
          tool: "crop",
          action: "video.cropToggle",
          label: "Crop and transform",
          mobileLabel: "Crop",
          icon: CropIcon,
        })}
        {toolButton({
          tool: "speed",
          action: "video.speedTool",
          label: "Speed",
          icon: GaugeIcon,
        })}
        {toolButton({
          tool: "audio",
          action: "video.audioTool",
          label: "Audio",
          mobileLabel: allMuted ? "Muted" : "Audio",
          icon: allMuted ? VolumeOffIcon : VolumeHighIcon,
        })}
      </DockBar>
    );
  }, [platform, exporting, commands, playhead, doc.segments, doc.tool, allMuted]);

  const doneButton = (
    <HintButton
      label="Done"
      showLabel
      variant={narrow ? "primary" : "ghost"}
      icon={<Icon icon={Tick02Icon} className="size-4" />}
      combo="Escape"
      platform={platform}
      onClick={commands.closeTool}
    />
  );

  const trimTray = (
    <TrayRow>
      <div className="flex shrink-0 items-center gap-1">
        <HintButton
          label="Set in"
          showLabel
          labelClassName="max-sm:hidden"
          icon={<Icon icon={ArrowRightToLineIcon} className="size-4" />}
          combo={comboFor("video.inPoint")}
          platform={platform}
          disabled={exporting}
          onClick={commands.inPoint}
        />
        <HintButton
          label="Set out"
          showLabel
          labelClassName="max-sm:hidden"
          icon={<Icon icon={ArrowLeftToLineIcon} className="size-4" />}
          combo={comboFor("video.outPoint")}
          platform={platform}
          disabled={exporting}
          onClick={commands.outPoint}
        />
      </div>
      <DockDivider className="max-sm:hidden" />
      <span
        className="timecode min-w-0 truncate text-xs whitespace-nowrap text-ink-muted max-sm:flex-1"
        aria-label="Kept range"
      >
        {trimBounds === null ? (
          "Everything is cut"
        ) : (
          <>
            <span className="text-ink">{formatTimecode(trimBounds.in, fps)}</span>
            {" → "}
            <span className="text-ink">{formatTimecode(trimBounds.out, fps)}</span>
            <span className="max-sm:hidden">{` · ${formatDurationLabel(keptDuration)} kept`}</span>
          </>
        )}
      </span>
      <DockDivider className="max-sm:hidden" />
      <div className="flex shrink-0 items-center gap-1">
        <HintButton
          label="Reset trim"
          showLabel
          labelClassName="max-sm:hidden"
          icon={<Icon icon={RotateLeft01Icon} className="size-4" />}
          platform={platform}
          disabled={exporting || !doc.segments.some((s) => s.deleted)}
          onClick={commands.resetTrim}
        />
        {narrow ? doneButton : null}
      </div>
    </TrayRow>
  );

  const cropTray = (
    <TrayRow>
      <TrayGroup label="Aspect" className="max-sm:flex-1">
        <PhoneScroller>
          <Segmented
            label="Crop aspect ratio"
            value={doc.cropAspect}
            options={ASPECT_OPTIONS}
            isValue={isAspect}
            onChange={commands.setAspect}
            className={SEGMENTED_CLASS}
            itemClassName={SEGMENT_ITEM_CLASS}
          />
        </PhoneScroller>
      </TrayGroup>
      <DockDivider className="max-sm:hidden" />
      <div className="flex shrink-0 items-center gap-1">
        <HintButton
          label="Rotate 90°"
          icon={<Icon icon={RotateClockwiseIcon} className="size-4" />}
          combo={comboFor("video.rotate")}
          platform={platform}
          disabled={exporting}
          onClick={commands.rotate}
        />
        <HintButton
          label="Flip horizontally"
          icon={<Icon icon={FlipHorizontalIcon} className="size-4" />}
          combo={comboFor("video.flip")}
          platform={platform}
          pressed={doc.flipX}
          variant={doc.flipX ? "secondary" : "ghost"}
          disabled={exporting}
          onClick={commands.flip}
        />
      </div>
      <span
        className="timecode shrink-0 text-xs whitespace-nowrap text-ink-muted max-sm:hidden"
        aria-label="Crop size"
      >
        {cropPixels.width} × {cropPixels.height} px
      </span>
      <DockDivider className="max-sm:hidden" />
      <div className="flex shrink-0 items-center gap-1">
        <HintButton
          label="Remove crop"
          showLabel
          labelClassName="max-sm:hidden"
          icon={<Icon icon={Cancel01Icon} className="size-4" />}
          platform={platform}
          disabled={exporting || (isFullRect(doc.crop) && doc.cropAspect === "free")}
          onClick={commands.removeCrop}
        />
        {doneButton}
      </div>
    </TrayRow>
  );

  const scopeSwitch = multiClip ? (
    <>
      <Segmented
        label="Apply to"
        value={scope}
        options={[
          { value: "clip", label: clipLabel, title: `${clipLabel}, under the playhead` },
          { value: "all", label: "All", title: "Every clip" },
        ]}
        isValue={isAdjustScope}
        onChange={setScopePick}
        className={`${SEGMENTED_CLASS} shrink-0`}
        itemClassName={`${SEGMENT_ITEM_CLASS} min-w-14`}
      />
      <DockDivider className="max-sm:hidden" />
    </>
  ) : null;

  const speedTray = (
    <TrayRow>
      {scopeSwitch}
      <TrayGroup label="Speed" className="max-sm:flex-1">
        <PhoneScroller>
          <Segmented
            label={scope === "clip" ? `${clipLabel} speed` : "Playback speed"}
            value={
              scope === "all" && doc.segments.some((s) => s.speed !== undefined)
                ? MIXED
                : String(shownSpeed)
            }
            options={SPEED_OPTIONS}
            isValue={isSpeedOption}
            onChange={(value) => commands.setSpeed(Number(value))}
            className={SEGMENTED_CLASS}
            itemClassName={SEGMENT_ITEM_CLASS}
          />
        </PhoneScroller>
      </TrayGroup>
      <DockDivider className="max-sm:hidden" />
      <span
        className={`timecode shrink-0 text-xs whitespace-nowrap text-ink-muted ${multiClip ? "max-sm:hidden" : ""}`}
        aria-label="Output duration"
        aria-live="polite"
      >
        <span className="text-ink">{formatDurationLabel(outputDuration)}</span> output
      </span>
      {narrow ? doneButton : null}
    </TrayRow>
  );

  const fadeControl = (edge: "in" | "out") => (
    // Labelled on phones too: the two fade groups look alike without their names. With several
    // clips the label says the fade is on the whole video, not the clip the scope points at.
    <div className="flex shrink-0 items-center gap-2">
      <span className="shrink-0 text-xs text-ink-muted">
        {multiClip ? `Video fade ${edge}` : `Fade ${edge}`}
      </span>
      <Segmented
        label={`Fade ${edge}${multiClip ? " for the whole video" : ""}`}
        value={String(edge === "in" ? doc.fadeIn : doc.fadeOut)}
        options={FADE_OPTIONS}
        isValue={isFadeOption}
        onChange={(value) => commands.setFade(edge, Number(value))}
        className={SEGMENTED_CLASS}
        itemClassName={SEGMENT_ITEM_CLASS}
      />
    </div>
  );

  const audioTray =
    probe.sourceAudio !== null ? (
      <TrayRow>
        {scopeSwitch}
        <PhoneScroller>
          <div className="flex items-center gap-3 max-sm:gap-2">
            <HintButton
              label={shownMuted ? "Unmute" : "Mute"}
              showLabel
              labelClassName="max-sm:hidden"
              icon={<Icon icon={shownMuted ? VolumeOffIcon : VolumeHighIcon} className="size-4" />}
              combo={comboFor("video.mute")}
              platform={platform}
              pressed={shownMuted}
              variant={shownMuted ? "secondary" : "ghost"}
              disabled={exporting}
              onClick={commands.toggleMute}
            />
            <InlineSlider
              label={scope === "clip" ? `${clipLabel} volume` : "Volume"}
              value={Math.round(shownVolume * 100)}
              min={0}
              max={200}
              unit="%"
              className="w-52 shrink-0 max-sm:w-36"
              labelClassName="min-w-0! text-xs! font-normal! text-ink-muted! max-sm:sr-only"
              onChange={(percent) =>
                setDraftVolume((draft) => ({
                  value: percent / 100,
                  // Keep the clip the drag started on even if the playhead moves meanwhile.
                  target: draft?.target ?? adjustTargetRef.current,
                }))
              }
              onCommit={(percent) => {
                const target = draftVolume?.target ?? adjustTargetRef.current;
                setDraftVolume(null);
                commit((s) => setSegmentVolume(s, target, percent / 100));
              }}
            />
            <DockDivider className="max-sm:hidden" />
            {fadeControl("in")}
            {fadeControl("out")}
          </div>
        </PhoneScroller>
        {narrow ? doneButton : null}
      </TrayRow>
    ) : (
      <TrayRow>
        <span className="flex items-center gap-2 px-1 text-xs whitespace-nowrap text-ink-muted max-sm:flex-1">
          <Icon icon={VolumeOffIcon} className="size-4" />
          This video has no audio track
        </span>
        {narrow ? doneButton : null}
      </TrayRow>
    );

  const tray = {
    none: null,
    trim: trimTray,
    crop: cropTray,
    speed: speedTray,
    audio: audioTray,
  }[doc.tool];

  const paused = shuttle.kind === "paused";
  const transport = useMemo(
    () => (
      <div className="flex items-center gap-0.5" role="toolbar" aria-label="Playback">
        <HintButton
          label={paused ? "Play" : "Pause"}
          icon={<Icon icon={paused ? PlayIcon : PauseIcon} className="size-4" />}
          combo={comboFor("video.playPause")}
          platform={platform}
          variant="secondary"
          disabled={exporting}
          onClick={commands.togglePlay}
        />
        <HintButton
          label="Previous frame"
          icon={<Icon icon={PreviousIcon} className="size-4" />}
          combo={comboFor("video.stepBack")}
          platform={platform}
          disabled={exporting}
          onClick={() => commands.step(-1)}
        />
        <HintButton
          label="Next frame"
          icon={<Icon icon={NextIcon} className="size-4" />}
          combo={comboFor("video.stepForward")}
          platform={platform}
          disabled={exporting}
          onClick={() => commands.step(1)}
        />
        <TimecodeReadout store={playhead} fps={fps} duration={duration} />
      </div>
    ),
    [paused, platform, exporting, commands, playhead, fps, duration],
  );

  const clipSpeeds = doc.segments.some((s) => !s.deleted && s.speed !== undefined);
  const summary = [
    `Keeping ${formatDurationLabel(keptDuration)} of ${formatDurationLabel(duration)}`,
    doc.speed === 1 && !clipSpeeds
      ? null
      : clipSpeeds
        ? `${formatDurationLabel(outputDuration)} output`
        : `${doc.speed}× → ${formatDurationLabel(outputDuration)}`,
    adjustedClips === 0 ? null : `${adjustedClips} clip${adjustedClips === 1 ? "" : "s"} adjusted`,
    doc.muted ? "muted" : doc.volume === 1 ? null : `volume ${Math.round(doc.volume * 100)}%`,
    !doc.muted && (doc.fadeIn > 0 || doc.fadeOut > 0) ? "fades" : null,
    getActiveCrop(doc) === null ? null : `cropped to ${cropPixels.width}×${cropPixels.height}`,
    doc.rotation === 0 ? null : `turned ${doc.rotation}°`,
    doc.flipX ? "flipped" : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");

  // The full turned frame inside the stage box; offset and scaled to show only the crop.
  const layerStyle: CSSProperties =
    previewCrop === null
      ? { left: 0, top: 0, width: "100%", height: "100%" }
      : {
          width: `${100 / previewCrop.width}%`,
          height: `${100 / previewCrop.height}%`,
          left: `${-(previewCrop.x / previewCrop.width) * 100}%`,
          top: `${-(previewCrop.y / previewCrop.height) * 100}%`,
        };
  // The element is laid out unturned, then turned and mirrored into the layer (turn first,
  // then mirror, as the export does).
  const videoStyle: CSSProperties = {
    width: quarterTurn ? `${(oriented.height / oriented.width) * 100}%` : "100%",
    height: quarterTurn ? `${(oriented.width / oriented.height) * 100}%` : "100%",
    transform: `translate(-50%, -50%)${doc.flipX ? " scaleX(-1)" : ""} rotate(${doc.rotation}deg)`,
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <EditorFrame bar={bar} tray={tray} trayLabel={TRAY_LABELS[doc.tool]}>
        <div
          ref={stageRef}
          className="relative flex min-h-[200px] flex-1 items-center justify-center overflow-hidden px-2 pt-[var(--dock-top)] pb-[max(12px,var(--dock-bottom))] sm:px-6"
        >
          <div
            className="relative overflow-hidden rounded-xs"
            style={{ width: box.width, height: box.height }}
          >
            <div className="absolute" style={layerStyle}>
              {url === null ? null : (
                <video
                  ref={attachVideo}
                  src={url}
                  aria-label={meta.name}
                  playsInline
                  preload="auto"
                  className="absolute top-1/2 left-1/2 block max-w-none"
                  style={videoStyle}
                  onEnded={() => setShuttle(SHUTTLE_PAUSED)}
                  onError={() => {
                    const message = "This browser can't play this video for preview.";
                    setPlaybackError(message);
                    onStatus(message, "error");
                  }}
                />
              )}
            </div>
            {cropShown ? (
              <CropOverlay
                rect={cropRect}
                aspect={doc.cropAspect}
                frame={oriented}
                onChange={onCropChange}
              />
            ) : null}
          </div>

          {shuttle.kind === "playing" && (shuttle.speed > 1 || shuttle.direction === "backward") ? (
            <div className="timecode absolute top-3 left-4 flex items-center gap-1.5 rounded-sm bg-canvas/80 px-2 py-1 text-xs text-ink shadow-sm backdrop-blur-sm">
              <Icon
                icon={shuttle.direction === "forward" ? FastForwardIcon : Backward01Icon}
                className="size-3.5"
              />
              {shuttle.speed}×
            </div>
          ) : null}

          {playbackError === null ? null : (
            <div
              role="alert"
              className="absolute inset-x-4 top-3 rounded-sm bg-canvas/90 p-3 text-sm text-ink shadow-sm"
            >
              {playbackError}
            </div>
          )}

          {exporting ? (
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-canvas/70 backdrop-blur-sm">
              <div
                className="alloy-panel flex w-64 flex-col gap-2 p-4"
                role="status"
                aria-live="polite"
              >
                <Progress.Root value={progressPercent} aria-label="Export progress">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-ink">Exporting {FORMAT_LABELS[doc.exportFormat]}</span>
                    <span className="timecode text-ink-muted">{progressPercent}%</span>
                  </div>
                  <Progress.Track className="mt-2">
                    <Progress.Indicator />
                  </Progress.Track>
                </Progress.Root>
              </div>
            </div>
          ) : null}
        </div>
      </EditorFrame>

      <Timeline
        transport={transport}
        duration={duration}
        frameRate={fps}
        frames={frames}
        segments={shownSegments}
        playhead={playhead}
        file={file}
        videoTrack={probe.videoTrack}
        audioTrack={probe.audioTrack}
        audioDimmed={doc.muted || doc.volume === 0}
        aspect={probe.width / probe.height}
        caption={summary}
        trim={exporting ? null : trimBounds}
        onScrub={onScrub}
        onTrim={onTrim}
        onToggleSegment={commands.toggleSegment}
      />
    </div>
  );
}

function TimecodeReadout(props: {
  readonly store: PlayheadStore;
  readonly fps: number;
  readonly duration: number;
}) {
  const time = usePlayhead(props.store);
  return (
    <span
      className="timecode px-2 text-xs whitespace-nowrap text-ink tabular-nums"
      aria-label="Playhead position"
    >
      {formatTimecode(time, props.fps)}
      <span className="text-ink-muted"> / {formatTimecode(props.duration, props.fps)}</span>
    </span>
  );
}

/** Cut or restore the segment under the playhead; the label follows that segment's state. */
function CutButton(props: {
  readonly store: PlayheadStore;
  readonly segments: readonly VideoSegment[];
  readonly platform: Platform;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const deleted = usePlayheadSelector(
    props.store,
    (time) => findSegmentAt(props.segments, time)?.deleted === true,
  );
  return (
    <HintButton
      label={deleted ? "Restore segment" : "Cut segment"}
      mobileLabel={deleted ? "Restore" : "Cut"}
      icon={<Icon icon={deleted ? RotateLeft01Icon : Delete02Icon} className="size-4" />}
      {...numberedHint("video.cutSegment")}
      platform={props.platform}
      disabled={props.disabled}
      onClick={props.onClick}
    />
  );
}
