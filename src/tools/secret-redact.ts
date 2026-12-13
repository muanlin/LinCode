/**
 * LinCode - 工具输出密钥脱敏 (secret-redact)
 *
 * 参考其他 Agent 的做法：进程环境变量里的密钥值（API Key、Token、口令等）
 * 一旦出现在工具输出中，就在交给模型之前替换为占位符，避免被写入会话记录或发往模型服务。
 * 只处理「名称像密钥、值足够长且不像普通开关」的环境变量，尽量不误伤正常输出。
 */

const SECRET_NAME_PATTERN = /(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY|ACCESS_?KEY|AUTH_?KEY)(?:_|$)/i;
/** 名称以这些后缀结尾的变量通常只是路径或变量名，不是密钥本身 */
const NON_SECRET_SUFFIX = /_(?:PATH|FILE|URL|ENV|DIR|NAME|ENABLED|MODE)$/i;
const PLACEHOLDER_PATTERN = /^(?:true|false|null|undefined|none|changeme|\d+)$/i;

export type SecretRedactor = (text: string) => string;

/**
 * 从环境变量中挑出疑似密钥的值，返回脱敏函数。
 * 值长度不足 8、含空白或形如开关取值的变量不参与匹配。
 */
export function createSecretRedactor(env: NodeJS.ProcessEnv): SecretRedactor {
  const secrets: { name: string; value: string }[] = [];
  for (const [name, raw] of Object.entries(env)) {
    if (typeof raw !== "string" || !SECRET_NAME_PATTERN.test(name) || NON_SECRET_SUFFIX.test(name)) {
      continue;
    }
    const value = raw.trim();
    if (value.length < 8 || /\s/.test(value) || PLACEHOLDER_PATTERN.test(value)) {
      continue;
    }
    secrets.push({ name, value });
  }
  // 先替换更长的值，避免短值先命中而破坏长值的匹配
  secrets.sort((a, b) => b.value.length - a.value.length);

  const redact: SecretRedactor = (text: string): string => {
    let result = text;
    for (const secret of secrets) {
      if (result.includes(secret.value)) {
        result = result.split(secret.value).join(`[已脱敏:${secret.name}]`);
      }
    }
    return result;
  };
  return redact;
}
