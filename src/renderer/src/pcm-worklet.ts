declare class AudioWorkletProcessor { readonly port: MessagePort }
declare function registerProcessor(name: string, processor: typeof PcmProcessor): void;

class PcmProcessor extends AudioWorkletProcessor {
  private finished = false;
  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data !== "finish") return;
      this.finished = true;
      this.port.postMessage(null);
    };
  }

  process(inputs: Float32Array[][]) {
    if (this.finished) return false;
    const input = inputs[0]?.[0];
    if (input?.length) this.port.postMessage(input);
    return true;
  }
}
registerProcessor("sudal-pcm", PcmProcessor);
export {};
