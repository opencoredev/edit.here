import { readFileSync } from "node:fs";
import path from "node:path";
import { createInitialVideoState, planVideoExport, uniformFrameTimes } from "@edit-here/core";
import { ALL_FORMATS, BlobSource, Input } from "mediabunny";
import { describe, expect, it } from "vitest";
import { CANARY, findLeaks } from "../bench/canaries.mjs";
import { exportVideo } from "../src/editors/video/export-video";

const fixtures = path.join(import.meta.dirname, "..", "bench", "fixtures");

function fixture(name: string): File {
  return new File([readFileSync(path.join(fixtures, name))], name);
}

describe("metadata-leak fixtures", () => {
  it.each([
    "canary.png",
    "canary.jpg",
    "canary.webp",
    "canary.mp4",
    "canary-iphone.mov",
    "canary-pce.mp4",
    "canary.webm",
    "canary-vorbis.webm",
  ])("%s carries canaries the scorer finds", (name) => {
    const leaks = findLeaks(readFileSync(path.join(fixtures, name)));
    expect(leaks).toContain(`comment:${CANARY.comment}`);
    expect(leaks.length).toBeGreaterThan(3);
  });
});

describe("video export metadata", () => {
  // Packet copy is the one export path that runs without WebCodecs, so it runs here; the bench
  // (bench/metadata-leak.mjs) covers every path in Chromium. Trims start at 0 so the first AAC
  // frame, where ffmpeg writes its ident, is copied too. Nothing decodes here, so audio that
  // can't be copied is left out with a warning.
  it.each([
    ["canary.mp4", "mp4", "aac", "copy"],
    ["canary-iphone.mov", "mp4", "aac", "copy"],
    ["canary-pce.mp4", "mp4", "aac", "dropped"],
    ["canary.webm", "webm", "opus", "dropped"],
  ] as const)(
    "a trim of %s copies packets and none of the source's data",
    async (name, format, audioCodec, audio) => {
      const file = fixture(name);
      const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
      const track = await input.getPrimaryVideoTrack();
      if (track === null) throw new Error("No video track.");
      const [duration, frameRate, codec] = [
        await input.computeDuration(),
        (await track.computePacketStats(30)).averagePacketRate,
        await track.getCodec(),
      ];
      const frame = {
        width: await track.getDisplayWidth(),
        height: await track.getDisplayHeight(),
      };
      input.dispose();
      const state = {
        ...createInitialVideoState(duration),
        exportFormat: format,
        segments: [{ id: "seg-0", start: 0, end: duration - 0.5, deleted: false }],
      };
      const plan = planVideoExport({ state, frame });
      if (plan.kind !== "trim") throw new Error(`Expected a trim plan, got ${plan.kind}.`);
      const result = await exportVideo({
        file,
        plan,
        sourceCodec: codec,
        sourceAudio: { codec: audioCodec, decodable: false },
        width: frame.width,
        height: frame.height,
        frameRate,
        frames: uniformFrameTimes({ fps: frameRate, duration }),
        keyHints: false,
        onProgress: () => undefined,
        signal: new AbortController().signal,
      });
      expect(result.format).toBe(format);
      expect(findLeaks(new Uint8Array(await result.blob.arrayBuffer()))).toEqual([]);
      const written = new Input({ source: new BlobSource(result.blob), formats: ALL_FORMATS });
      expect((await written.getPrimaryAudioTrack()) === null).toBe(audio === "dropped");
      expect(result.warnings.length > 0).toBe(audio === "dropped");
      for (const out of await written.getTracks()) {
        expect(await out.getName()).toBeNull();
        expect(await out.getLanguageCode()).toBe("und");
        expect(await out.getDisposition()).toMatchObject({ default: true, commentary: false });
      }
      // The muxer stamps the export's own time; nothing else is written.
      const { creationTime, ...tags } = await written.getMetadataTags();
      expect(tags).toEqual({});
      expect(creationTime?.getUTCFullYear()).not.toBe(1987);
      written.dispose();
    },
  );
});
