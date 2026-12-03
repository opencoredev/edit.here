/** Reads what the editor needs from a video file with mediabunny: duration, size, frame rate. */
import {
  frameTimesFromTimestamps,
  normalizeFrameRate,
  resolveDefaultVideoExportFormat,
  uniformFrameTimes,
  type FrameTimes,
  type VideoExportFormat,
} from "@edit-here/core";
import {
  ALL_FORMATS,
  BlobSource,
  canEncodeAudio,
  EncodedPacketSink,
  canEncodeVideo,
  Input,
  type InputAudioTrack,
  type AudioCodec,
  type InputVideoTrack,
  type VideoCodec,
} from "mediabunny";

/** The primary audio track's codec and whether this browser decodes it; `null` without audio. */
export type SourceAudioTrack = {
  readonly codec: AudioCodec | null;
  readonly decodable: boolean;
} | null;

export type VideoProbe = {
  readonly input: Input<BlobSource>;
  readonly videoTrack: InputVideoTrack;
  /** Null when the file has no audio or the browser can't decode it. */
  readonly audioTrack: InputAudioTrack | null;
  /** The primary audio track's codec and decodability, even when it can't be decoded. */
  readonly sourceAudio: SourceAudioTrack;
  readonly duration: number;
  readonly frameRate: number;
  /**
   * When each frame starts, read from the file, so frame steps and edits match what plays. Ends
   * with the picture, which can be before `duration` when the audio runs longer.
   */
  readonly frames: FrameTimes;
  /** Display size in pixels (rotation metadata applied). */
  readonly width: number;
  readonly height: number;
  readonly videoCodec: VideoCodec | null;
  /** The format a fresh document starts on: one this browser can export (`defaultVideoExportFormat`). */
  readonly defaultExportFormat: VideoExportFormat;
};

export type ProbeResult =
  | { readonly kind: "ready"; readonly probe: VideoProbe }
  | { readonly kind: "unsupported"; readonly message: string };

const CODEC_NAMES: Readonly<Record<VideoCodec, string>> = {
  avc: "H.264",
  hevc: "HEVC (H.265)",
  vp8: "VP8",
  vp9: "VP9",
  av1: "AV1",
  prores: "ProRes",
};

export async function probeVideo(file: File): Promise<ProbeResult> {
  // WebCodecs exists only in secure contexts, so on a plain-http address every codec looks
  // unsupported. Say what's actually wrong.
  if (typeof VideoDecoder === "undefined" && !window.isSecureContext) {
    return {
      kind: "unsupported",
      message: "Video editing needs a secure connection. Open edit.here over HTTPS.",
    };
  }
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const name = file.name;
  const unsupported = (message: string): ProbeResult => {
    input.dispose();
    return { kind: "unsupported", message };
  };
  try {
    if (!(await input.canRead()))
      return unsupported(
        `${name} couldn't be opened. It may be damaged, or in a format this browser can't read. Try an MP4 (H.264) or WebM (VP9) file.`,
      );
    const videoTrack = await input.getPrimaryVideoTrack();
    if (videoTrack === null)
      return unsupported(
        `${name} couldn't be opened: it has no video track, or the file is damaged.`,
      );
    const videoCodec = await videoTrack.getCodec();
    if (!(await videoTrack.canDecode())) {
      const codecName = videoCodec === null ? "this" : CODEC_NAMES[videoCodec];
      return unsupported(
        `This browser can't play ${codecName} video, so ${name} couldn't be opened. Try an MP4 (H.264) or WebM (VP9) file, or another browser.`,
      );
    }
    const audio = await input.getPrimaryAudioTrack();
    const sourceAudio: SourceAudioTrack =
      audio === null ? null : { codec: await audio.getCodec(), decodable: await audio.canDecode() };
    const audioTrack = audio !== null && sourceAudio?.decodable === true ? audio : null;
    const [duration, videoDuration, width, height, stats, timestamps] = await Promise.all([
      input.computeDuration(),
      videoTrack.computeDuration(),
      videoTrack.getDisplayWidth(),
      videoTrack.getDisplayHeight(),
      videoTrack.computePacketStats(120),
      // Without the frame times the editor falls back to a constant-rate grid.
      packetTimestamps(videoTrack).catch((): number[] => []),
    ]);
    if (!Number.isFinite(duration) || duration <= 0) {
      return unsupported(`${name} has no playable frames. The file may be damaged.`);
    }
    // Each encoder check costs tens of milliseconds, so ask only what the default depends on.
    const defaultExportFormat = await resolveDefaultVideoExportFormat({
      hasAudio: sourceAudio !== null,
      canEncodeAudio: (codec) => canEncodeAudio(codec).catch(() => false),
      // Encoders want even sizes; the export rounds the same way.
      canEncodeVideo: (codec) =>
        canEncodeVideo(codec, {
          width: Math.max(2, width - (width % 2)),
          height: Math.max(2, height - (height % 2)),
        }).catch(() => false),
    });
    const frameRate = normalizeFrameRate(stats.averagePacketRate);
    // The picture ends with the video track, which can stop before a longer audio track. A last
    // packet without a duration still shows for a frame.
    const lastTimestamp = timestamps.reduce((a, b) => Math.max(a, b), -Infinity);
    const pictureEnd =
      videoDuration > lastTimestamp ? videoDuration : lastTimestamp + 1 / frameRate;
    const videoEnd =
      Number.isFinite(pictureEnd) && pictureEnd > 0 ? Math.min(duration, pictureEnd) : duration;
    const indexed = frameTimesFromTimestamps({ timestamps, end: videoEnd });
    if (indexed === null && videoEnd * frameRate > MAX_FRAMES) {
      return unsupported(`${name} is too long to edit here. Try a clip under a few hours.`);
    }
    return {
      kind: "ready",
      probe: {
        input,
        videoTrack,
        audioTrack,
        sourceAudio,
        duration,
        frameRate,
        frames: indexed ?? uniformFrameTimes({ fps: frameRate, duration: videoEnd }),
        width,
        height,
        videoCodec,
        defaultExportFormat,
      },
    };
  } catch {
    return unsupported(`${name} couldn't be opened. The file may be damaged or cut short.`);
  }
}

/**
 * The most frames the editor indexes: about 9 hours at 60 fps. A file's index can claim any
 * number of packets, so a crafted file must not make the tab hold one entry per claimed frame.
 */
const MAX_FRAMES = 2_000_000;

/**
 * Every video packet's timestamp, read from the container's index without loading frame data.
 * Empty past `MAX_FRAMES`, which leaves the editor on the constant-rate grid.
 */
async function packetTimestamps(track: InputVideoTrack): Promise<number[]> {
  const timestamps: number[] = [];
  const sink = new EncodedPacketSink(track);
  for await (const packet of sink.packets(undefined, undefined, { metadataOnly: true })) {
    if (timestamps.length >= MAX_FRAMES) return [];
    timestamps.push(packet.timestamp);
  }
  return timestamps;
}
