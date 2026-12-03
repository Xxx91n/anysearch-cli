// 构建时 tsup 用 define 注入 __PACKAGE_VERSION__；tsx / 单测没有这层注入，
// 退回 0.0.0（只影响测试产物，安装包永远是真实版本）。
declare const __PACKAGE_VERSION__: string | undefined;

export const PKG_VERSION: string =
  typeof __PACKAGE_VERSION__ === "string" && __PACKAGE_VERSION__ ? __PACKAGE_VERSION__ : "0.0.0";
