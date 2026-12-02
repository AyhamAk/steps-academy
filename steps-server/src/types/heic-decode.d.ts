declare module "heic-decode" {
  function decode(input: {
    buffer: Buffer | Uint8Array;
  }): Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
  export default decode;
}
