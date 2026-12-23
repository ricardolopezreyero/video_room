// RLR · Wrangler entrega los .wasm ya compilados.
declare module "*.wasm" {
  const modulo: WebAssembly.Module;
  export default modulo;
}
