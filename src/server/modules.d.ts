/** Files ending in .bin are imported as their bytes (a "Data" module of the Cloudflare Vite plugin). */
declare module '*.bin' {
  const data: ArrayBuffer
  export default data
}
