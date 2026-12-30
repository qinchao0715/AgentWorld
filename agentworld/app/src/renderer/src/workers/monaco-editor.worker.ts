// Monaco editor worker 入口垫片。
// 直接写 'monaco-editor/esm/vs/editor/editor.worker?worker&inline' 会被 monaco 0.58 的
// exports 映射（"./*" → "./esm/vs/*.js"）解析成重复前缀而失败，所以这里用官方导出的路径
// 'monaco-editor/editor/editor.worker'，再由 Vite 以 ?worker&inline 打成内联 worker。
import 'monaco-editor/editor/editor.worker'
