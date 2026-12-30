/// <reference types="vite/client" />

// Vite 的 ?worker&inline 导入：把 worker 以 blob 形式内联，file:// 下也能真正跑起来
declare module '*?worker&inline' {
  const WorkerFactory: new () => Worker
  export default WorkerFactory
}
