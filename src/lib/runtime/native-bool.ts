/**
 * native-bool.ts —— 从 macOS 系统框架里取几个「无参、返回 bool」的 C 函数(2026-12-08,设置时权限)。
 *
 * 全仓唯一用 Bun FFI 的地方(no-bun-globals.test.ts 的 FFI 禁令里单列了这一个文件,理由写在那边):
 * 屏幕录制的「只查不问」(CGPreflightScreenCaptureAccess)和「请求」只有 C 接口 —— JXA / AppleScriptObjC
 * 都调不到(2026-12-08 实测 `$.CGPreflightScreenCaptureAccess` 是 undefined),系统自带的命令行也没有。
 *
 * 只 dlopen 系统框架里**已有**的符号,不编译任何 C 源码(2026-09 换掉 FFI 时的顾虑是 `cc()` 编译要 Xcode 命令行工具)。
 * 懒加载:只有真的在 macOS 上调用时才 import;Node 下 / 加载失败一律抛给调用方,由它记成「不知道」。
 * 函数名由调用方传进来,这里不认识任何具体的系统函数(哪个会弹框由 lib/screen-access.ts 管,守卫也盯在那边)。
 */
export interface NativeBoolLibrary {
  call(name: string): boolean
  close(): void
}

export async function openNativeBoolFunctions(libraryPath: string, names: readonly string[]): Promise<NativeBoolLibrary> {
  const ffi = await import('bun:ffi')
  const defs = Object.fromEntries(names.map(n => [n, { args: [], returns: ffi.FFIType.bool }]))
  const lib = ffi.dlopen(libraryPath, defs)
  const symbols = lib.symbols as unknown as Record<string, () => boolean>
  return {
    call(name) {
      const fn = symbols[name]
      if (typeof fn !== 'function') throw new Error(`native function not loaded: ${name}`)
      return Boolean(fn())
    },
    close() { lib.close() },
  }
}
