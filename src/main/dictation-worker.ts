// 한 번의 받아쓰기마다 별도 프로세스에서 실행해 네이티브 오류를 격리하고 종료 시 모델과 음성을 함께 해제한다.
import { createRequire } from "node:module";
import type { DictationLanguage } from "@shared/dictation";

interface Whisper {
  transcribeData(pcm: ArrayBuffer, options: { language: DictationLanguage; maxThreads: number; temperature: number }):
    { promise: Promise<{ result: string }> };
  release(): Promise<void>;
}

process.parentPort.once("message", async ({ data }) => {
  const { model, useGpu } = data;
  try {
    const require = createRequire(import.meta.url);
    const { WhisperContext } = require(`@fugood/node-whisper-${process.platform}-${process.arch}`);
    const context: Whisper = await new WhisperContext({ filePath: model, useGpu, useFlashAttn: true });
    const audio = new Promise<{ pcm: ArrayBuffer; language: DictationLanguage }>(resolve => {
      process.parentPort.once("message", event => resolve(event.data));
    });
    process.parentPort.postMessage(true);
    const { pcm, language } = await audio;
    let text: string;
    try {
      const { result } = await context.transcribeData(pcm, { language, maxThreads: 4, temperature: 0 }).promise;
      text = result.trim();
    } finally {
      await context.release();
    }
    process.parentPort.postMessage(text);
  } catch {
    process.parentPort.postMessage(null);
  }
});
