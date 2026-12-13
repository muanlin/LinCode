/**
 * LinCode - 会话事件格式迁移链 (session-migrations)
 *
 * 会话事件文件带有 formatVersion。读取旧版本事件时，按「逐版迁移」的方式依次升级到当前版本：
 * 每个迁移函数只负责把 v(N) 的事件改写成 v(N+1) 的形态。当前只有 v1，尚无历史格式，
 * 这里先建立迁移机制，后续格式变更时注册对应迁移即可继续读取旧会话。
 */

export type SessionEventRecord = Record<string, unknown>;

/** 把一个 v(N) 事件改写为 v(N+1) 事件；无法迁移时抛出带原因的错误 */
export type SessionEventMigration = (event: SessionEventRecord) => SessionEventRecord;

/** 源版本 -> 迁移到下一版的函数 */
export type SessionEventMigrationTable = ReadonlyMap<number, SessionEventMigration>;

export interface SessionEventMigrator {
  /** 把 fromVersion 的事件升级到 toVersion；已是目标版本时原样返回 */
  migrateTo(event: SessionEventRecord, fromVersion: number, toVersion: number): SessionEventRecord;
}

export function createSessionEventMigrator(table: SessionEventMigrationTable): SessionEventMigrator {
  return {
    migrateTo(event, fromVersion, toVersion) {
      if (fromVersion === toVersion) {
        return event;
      }
      if (fromVersion > toVersion) {
        throw new Error(
          `事件格式版本 v${fromVersion} 高于当前支持的 v${toVersion}，请升级 LinCode 后再读取`
        );
      }
      let current = event;
      for (let version = fromVersion; version < toVersion; version += 1) {
        const migration = table.get(version);
        if (migration === undefined) {
          throw new Error(`缺少事件格式 v${version} 到 v${version + 1} 的迁移步骤，无法读取该会话`);
        }
        current = migration(current);
      }
      return { ...current, formatVersion: toVersion };
    }
  };
}

/** 内置迁移表：当前 v1 为首个格式，暂无历史版本需要迁移 */
export const BUILTIN_SESSION_MIGRATIONS: SessionEventMigrationTable = new Map();

export const builtinSessionEventMigrator = createSessionEventMigrator(BUILTIN_SESSION_MIGRATIONS);
