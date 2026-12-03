export const WORKLET_NAME = "frame-forwarder";

// Names that exist only inside an AudioWorkletGlobalScope.
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

// Runs inside the audio thread: hands each 128-sample frame of the first input to the page.
// Self-contained on purpose: workletModuleUrl() ships this function's source as the module.
function workletMain(): void {
  class FrameForwarder extends AudioWorkletProcessor {
    process(inputs: Float32Array[][]): boolean {
      const channel = inputs[0]?.[0];
      if (channel !== undefined) this.port.postMessage(channel.slice());
      return true;
    }
  }
  registerProcessor("frame-forwarder", FrameForwarder);
}

// A Blob, because the server serves only /app.js and the worklet must be its own module.
export function workletModuleUrl(): string {
  const source = `(${workletMain.toString()})();`;
  return URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
}
