// 构建时 tsup 用 define 注入 __PACKAGE_VERSION__；没走这层构建（tsx 直跑源码、
// 单测）退回 0.0.0。
declare const __PACKAGE_VERSION__: string | undefined;

export const PKG_VERSION: string =
  typeof __PACKAGE_VERSION__ === "string" && __PACKAGE_VERSION__ ? __PACKAGE_VERSION__ : "0.0.0";
