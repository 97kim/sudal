import { WakeAudio, type WakeClip } from "./wake-audio";

declare const currentTime: number;
declare class AudioWorkletProcessor { readonly port: MessagePort }
declare function registerProcessor(name: string, processor: typeof WakeProcessor): void;

class WakeProcessor extends AudioWorkletProcessor {
  private readonly audio: WakeAudio;
  constructor(options: { processorOptions: { speaker: boolean } }) {
    super();
    this.audio = new WakeAudio(options.processorOptions.speaker);
  }
  private readonly emit = (clip: WakeClip) => {
    this.port.postMessage({ ...clip, at: currentTime }, clip.pcm ? [clip.pcm] : []);
  };
  process(inputs: Float32Array[][]) {
    const input = inputs[0]?.[0];
    if (input) this.audio.push(input, this.emit);
    return true;
  }
}
registerProcessor("sudal-wake", WakeProcessor);
