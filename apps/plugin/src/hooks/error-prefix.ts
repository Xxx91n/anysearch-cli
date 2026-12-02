// 适配器 fail-open 时往 stderr 写的那一行开头。CLI 的装完验证按这个前缀认
// 「适配器报错了」，两边共用一份，别各写各的。
export const HOOK_ERROR_PREFIX = "[anysearch] hook error: ";
