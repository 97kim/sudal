// 한 호출어의 파형과 모델은 이 프로세스가 끝날 때 함께 폐기한다.
import { speakerBinding } from "./speaker-binding";
import { createRequire } from "node:module";
import { DICTATION_HZ } from "@shared/dictation";

process.parentPort.once("message", ({ data }) => {
  try {
    const require = createRequire(import.meta.url);
    const addon = require(speakerBinding());
    const extractor = addon.createSpeakerEmbeddingExtractor({
      model: data.model, numThreads: 2, debug: 0, provider: "cpu",
    });
    const stream = addon.speakerEmbeddingExtractorCreateStream(extractor);
    addon.acceptWaveformOnline(stream, { sampleRate: DICTATION_HZ, samples: new Float32Array(data.pcm) });
    addon.inputFinished(stream);
    if (!addon.speakerEmbeddingExtractorIsReady(extractor, stream)) {
      process.parentPort.postMessage(null);
      return;
    }
    // Electron에서는 외부 메모리를 가리키는 ArrayBuffer를 만들 수 없다.
    const vector: Float32Array = addon.speakerEmbeddingExtractorComputeEmbedding(extractor, stream, false);
    process.parentPort.postMessage(Array.from(vector));
  } catch {
    process.parentPort.postMessage("failed");
  }
});
