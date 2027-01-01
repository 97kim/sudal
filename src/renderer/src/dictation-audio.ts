import { DICTATION_HZ, DICTATION_MAX_BYTES } from "@shared/dictation";
import type { WakeClip } from "./wake-audio";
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
  const stream = await openMicrophone(signal);
  let context: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    if (worklet) {
      worklet.onprocessorerror = null;
      worklet.port.close();
      worklet.disconnect();
    }
    for (const track of stream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    void context?.close();
  };
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", close, { once: true });
    for (const track of stream.getAudioTracks()) track.onended = interrupted;
    context = new AudioContext({ sampleRate: DICTATION_HZ });
    if (context.sampleRate !== DICTATION_HZ) throw new Error("Unexpected sample rate");
    await context.audioWorklet.addModule(workletUrl);
    if (signal.aborted) return;
    if (context.state === "suspended") await context.resume();
    if (signal.aborted) return;
    worklet = new AudioWorkletNode(context, "sudal-wake", {
      numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit", processorOptions: { speaker },
    });
    worklet.onprocessorerror = interrupted;
    worklet.port.onmessage = ({ data }: MessageEvent<WakeClip & { at: number }>) => {
      if (!signal.aborted && context && context.currentTime - data.at < 1) onPhrase(data);
    };
    context.createMediaStreamSource(stream).connect(worklet);
  } catch (error) {
    close();
    throw error;
  }
}

export async function startRecording(signal: AbortSignal, interrupted: () => void): Promise<Recording> {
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
