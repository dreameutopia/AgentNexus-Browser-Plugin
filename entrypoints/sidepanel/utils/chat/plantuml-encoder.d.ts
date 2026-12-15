/**
 * plantuml-encoder 的最小类型声明。
 *
 * 说明：
 * - 该包未自带 TypeScript 类型（package.json 无 types 字段），直接动态 import
 *   会破坏 vue-tsc；在此声明 diagram-renderer 实际用到的 API 面。
 * - 包的**真实导出是 `encode` / `decode`**（`lib/encoder.js` = deflate + PlantUML
 *   Base64 变体；浏览器入口 `browser-index.js` 走预打包的 dist）。早期声明写的
 *   `encode64` 只是包内部的模块名，**不是导出**——调用它必然得到
 *   “encode64 is not a function”。
 */
declare module 'plantuml-encoder' {
  /** 把 PlantUML 源码编码为服务器 URL 段（UTF-8 → deflate-raw → PlantUML Base64 变体） */
  export function encode(plantuml: string): string

  /** encode 的逆操作（本项目未使用，仅为声明完整性） */
  export function decode(encoded: string): string
}
