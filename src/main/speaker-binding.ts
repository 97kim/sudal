export function speakerBinding(platform = process.platform, arch = process.arch) {
  if (platform === "darwin" && arch === "arm64") return "sherpa-onnx-darwin-arm64";
  if (platform === "win32" && arch === "x64") return "sherpa-onnx-win-x64";
  throw new Error("Unsupported speaker runtime");
}
