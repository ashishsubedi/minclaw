import { describe, expect, it } from "bun:test";
import { findLocalWhisper, transcribeAudio } from "../src/media.ts";
import { existsSync, unlinkSync } from "fs";

describe("Media & Transcription", () => {
  it("finds local whisper binary via WHISPER_PATH", () => {
    const originalPath = process.env.WHISPER_PATH;
    try {
      process.env.WHISPER_PATH = process.execPath;
      expect(findLocalWhisper()).toBe(process.execPath);
      expect(existsSync(process.execPath)).toBe(true);
    } finally {
      if (originalPath === undefined) delete process.env.WHISPER_PATH;
      else process.env.WHISPER_PATH = originalPath;
    }
  });

  it("handles missing audio file gracefully", async () => {
    const res = await transcribeAudio("/tmp/non_existent_audio_file_123.ogg");
    expect(res).toBeNull();
  });
});
