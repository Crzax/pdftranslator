/// <reference types="vite/client" />

// Vite's `?url` suffix yields the asset's resolved URL as a string.
declare module '*?url' {
  const url: string
  export default url
}
