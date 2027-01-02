import { DICTATION_CHUNK_BYTES, DICTATION_HZ, DICTATION_MAX_BYTES } from "@shared/dictation";
import type { WakeClip } from "./wake-audio";
import pcmUrl from "./pcm-worklet.ts?worker&url";
import workletUrl from "./wake-worklet.ts?worker&url";

export interface Recording {
  level(): number;
  finish(): Promise<ArrayBuffer>;
}

async function openMicrophone(signal: AbortSignal) {
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });
  // 권한 창을 기다리는 동안 탭을 나갔을 수도 있다.
  if (signal.aborted) {
    for (const track of stream.getTracks()) track.stop();
    signal.throwIfAborted();
  }
  return stream;
}

/** 후보가 완성될 때만 호출어 특징과 선택적인 화자 확인용 파형을 받는다. */
export async function listenForWakeWord(signal: AbortSignal, speaker: boolean,
  onPhrase: (clip: WakeClip) => void, interrupted: () => void) {
  await capture<WakeClip & { at: number }>(signal, interrupted, workletUrl, "sudal-wake", { speaker },
    (clip, context) => { if (context.currentTime - clip.at < 1) onPhrase(clip); });
}

async function capture<T>(signal: AbortSignal, interrupted: () => void, url: string, name: string,
  options: object, receive: (data: T, context: AudioContext) => void) {
  const stream = await openMicrophone(signal);
  let context: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let closed = false;
  const stopTracks = () => {
    for (const track of stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    if (worklet) {
      worklet.onprocessorerror = null;
      worklet.port.close();
      worklet.disconnect();
    }
    stopTracks();
    void context?.close();
  };
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", close, { once: true });
    for (const track of stream.getAudioTracks()) track.onended = interrupted;
    context = new AudioContext({ sampleRate: DICTATION_HZ });
    if (context.sampleRate !== DICTATION_HZ) throw new Error("Unexpected sample rate");
    await context.audioWorklet.addModule(url);
    signal.throwIfAborted();
    if (context.state === "suspended") await context.resume();
    signal.throwIfAborted();
    worklet = new AudioWorkletNode(context, name, {
      numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit", processorOptions: options,
    });
    worklet.onprocessorerror = interrupted;
    worklet.port.onmessage = ({ data }: MessageEvent<T>) => {
      if (!closed && context) receive(data, context);
    };
    context.createMediaStreamSource(stream).connect(worklet);
    return { close, stopTracks, port: worklet.port };
  } catch (error) {
    close();
    throw error;
  }
}

// 미리보기와 확정에 같은 PCM을 사용한다. 마지막 100ms 미만도 확정할 때 포함한다.
async function startStreaming(signal: AbortSignal, interrupted: () => void, send: (pcm: ArrayBuffer) => void): Promise<Recording> {
  const samples = new Int16Array(DICTATION_MAX_BYTES / 2);
  const frames = DICTATION_CHUNK_BYTES / 2;
  let count = 0;
  let level = 0;
  let drained: (() => void) | undefined;
  const { close, stopTracks, port } = await capture<Float32Array | null>(signal, interrupted, pcmUrl, "sudal-pcm", {}, input => {
    if (input === null) return drained?.();
    let energy = 0;
    for (const sample of input) {
      if (count >= samples.length) break;
      energy += sample * sample;
      samples[count++] = Math.max(-32768, Math.min(32767, sample * 32768));
      if (count % frames === 0) send(samples.slice(count - frames, count).buffer);
    }
    level = Math.min(1, Math.sqrt(energy / input.length) * 8);
  });
  return {
    level: () => level,
    async finish() {
      signal.throwIfAborted();
      // 마이크는 즉시 끄고, 같은 포트에서 종료 응답보다 먼저 도착하는 PCM까지 받는다.
      stopTracks();
      try {
        await new Promise<void>(resolve => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, 1000); // 오디오 장치가 멈춰도 확정을 막지 않는다.
          drained = done;
          signal.addEventListener("abort", done, { once: true });
          port.postMessage("finish");
        });
        signal.throwIfAborted();
        return samples.slice(0, count).buffer;
      } finally {
        close();
      }
    },
  };
}

export async function startRecording(signal: AbortSignal, interrupted: () => void, send?: (pcm: ArrayBuffer) => void): Promise<Recording> {
  if (send) return startStreaming(signal, interrupted, send);
  const stream = await openMicrophone(signal);
  let context: AudioContext | undefined;
  const close = () => {
    for (const track of stream.getTracks()) track.stop();
    void context?.close();
  };
  try {
    signal.throwIfAborted();
    const recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
    context = new AudioContext();
    if (context.state === "suspended") void context.resume().catch(() => {});
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(stream).connect(analyser);
    const frame = new Float32Array(analyser.fftSize);
    const chunks: Blob[] = [];
    recorder.ondataavailable = e => { if (e.data.size && !signal.aborted) chunks.push(e.data); };
    const stopped = new Promise<void>(resolve => { recorder.onstop = () => resolve(); });
    const stop = () => {
      signal.removeEventListener("abort", stop);
      recorder.onerror = null;
      for (const track of stream.getTracks()) track.onended = null;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } finally {
        close();
      }
    };
    recorder.onerror = interrupted;
    for (const track of stream.getAudioTracks()) track.onended = interrupted;
    recorder.start(1000);
    const started = performance.now();
    signal.addEventListener("abort", stop, { once: true });
    return {
      level() {
        analyser.getFloatTimeDomainData(frame);
        let energy = 0;
        for (const v of frame) energy += v * v;
        return Math.min(1, Math.sqrt(energy / frame.length) * 8);
      },
      async finish() {
        // 인식하는 동안에는 이미 마이크가 꺼져 있다. 음성 파일은 만들지 않는다.
        stop();
        await stopped;
        signal.throwIfAborted();
        if (!chunks.length || performance.now() - started < 200) return new ArrayBuffer(0);
        const decoder = new OfflineAudioContext(1, 1, DICTATION_HZ);
        const audio = await decoder.decodeAudioData(await new Blob(chunks).arrayBuffer());
        // 일부 장치는 모노 요청에도 스테레오를 돌려준다. 오른쪽 입력도 포함한다.
        const left = audio.getChannelData(0);
        const right = audio.numberOfChannels > 1 ? audio.getChannelData(1) : null;
        const samples = new Int16Array(Math.min(left.length, DICTATION_MAX_BYTES / 2));
        for (let i = 0; i < samples.length; i++) {
          const sample = right ? (left[i] + right[i]) / 2 : left[i];
          samples[i] = Math.max(-32768, Math.min(32767, sample * 32768));
        }
        return samples.buffer;
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
