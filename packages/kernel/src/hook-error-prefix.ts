// 适配器 fail-open 时往 stderr 写的唯一一种报错行前缀。插件四个适配器和 CLI
// 的会话层探针共用这一份：探针只认这一行，别在两边各抄一份字面量。
export const HOOK_ERROR_PREFIX = "[anysearch] hook error: ";
