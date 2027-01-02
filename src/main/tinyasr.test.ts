import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TinyTranscript } from "./tinyasr";

test("TinyASR의 임시 단어는 매번 교체하고 확정된 단어와 문장부호만 이어 붙인다", () => {
  const transcript = new TinyTranscript();
  assert.equal(transcript.update([{ type: "partial", open: [], tail: [{ text: "안녕" }] }]), "안녕");
  assert.equal(transcript.update([
    { type: "commit", words: [{ text: "안녕하세요" }, { text: ".", join: true }] },
    { type: "eou" },
    { type: "partial", open: [{ text: "반" }], tail: [{ text: "갑", join: true }] },
  ]), "안녕하세요. 반갑");
  assert.equal(transcript.update([]), "안녕하세요. 반갑");
  assert.equal(transcript.update([{ type: "commit", words: [{ text: "반갑습니다." }] }]), "안녕하세요. 반갑습니다.");
  assert.equal(transcript.update([{ type: "replace", words: [{ text: "Hello!" }] }]), "Hello!");
});

test("TinyASR 발화나 녹음이 끝나면 미확정 단어를 입력하지 않는다", () => {
  const transcript = new TinyTranscript();
  const partial = { type: "partial" as const, open: [], tail: [{ text: "임시" }] };
  transcript.update([partial]);
  assert.equal(transcript.finish([]), "");
  assert.equal(transcript.update([{ type: "eou" }]), "");
  transcript.update([{ type: "commit", words: [{ text: "확정" }] }, partial]);
  assert.equal(transcript.finish([{ type: "eou" }]), "확정");
  transcript.update([partial]);
  assert.equal(transcript.finish([{ type: "replace", words: [{ text: "최종" }] }]), "최종");
});

test("배포하는 TinyASR 엔진과 Silero VAD는 지정한 버전의 원본과 일치한다", () => {
  const files = {
    "tinyasr.wasm": "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7",
    "silero_vad.onnx.gz": "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
  };
  for (const [file, hash] of Object.entries(files)) {
    const data = readFileSync(new URL("./tinyasr/" + file, import.meta.url));
    assert.equal(createHash("sha256").update(data).digest("hex"), hash);
  }
});
