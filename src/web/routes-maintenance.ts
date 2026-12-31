/**
 * LinCode Web API - 系统维护、备份恢复与出厂重置路由 (/api/maintenance/*)
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  cleanCategories,
  createBackup,
  createMaintenanceProductProfile,
  diagnoseSystem,
  executeFactoryReset,
  inspectFactoryPlugins,
  inspectStorageInventory,
  isDataCategoryId,
  listBackups,
  previewFactoryReset,
  previewRestore,
  repairSystem,
  restoreBackup,
  restoreFactoryPlugins,
  type DataCategoryId,
  type FactoryResetLevel,
  type RestoreConflictStrategy
} from "../maintenance/index.ts";
import type { WebApiDeps } from "./api-router.ts";
import { asRecord, sendJson } from "./http-helpers.ts";
import { HttpError, readJsonBody } from "./security.ts";

export async function handleMaintenanceRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  deps: WebApiDeps
): Promise<boolean> {
  if (!pathname.startsWith("/api/maintenance/")) {
    return false;
  }

  const profile =
    deps.maintenanceProfile ??
    createMaintenanceProductProfile({
      productName: deps.brand?.productName,
      productVersion: deps.brand?.productVersion,
      workspaceDir: deps.cwd ?? process.cwd(),
      workspaceStateDir: deps.brand?.stateDir,
      sessionsDir: deps.sessionService.getStorageDir?.()
    });

  const parseCategoryList = (raw: unknown): DataCategoryId[] | undefined => {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) throw new HttpError(400, "categories 必须是数组");
    const out: DataCategoryId[] = [];
    for (const item of raw) {
      if (!isDataCategoryId(item)) throw new HttpError(400, `非法数据分类 '${String(item)}'`);
      out.push(item);
    }
    return out;
  };

  if (method === "GET" && pathname === "/api/maintenance/overview") {
    const [inventory, factoryPlugins, backups] = await Promise.all([
      inspectStorageInventory(profile),
      inspectFactoryPlugins(profile),
      listBackups(profile)
    ]);
    sendJson(res, 200, {
      ok: true,
      product: {
        productId: profile.productId,
        productName: profile.productName,
        productVersion: profile.productVersion,
        frameworkVersion: profile.frameworkVersion,
        workspaceStateDir: profile.workspaceStateDir
      },
      inventory,
      factoryPlugins,
      backups
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/maintenance/diagnose") {
    sendJson(res, 200, await diagnoseSystem(profile));
    return true;
  }

  if (method === "POST" && pathname === "/api/maintenance/repair") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const actionIds = Array.isArray(body["actionIds"])
      ? body["actionIds"].filter((x): x is string => typeof x === "string")
      : undefined;
    const result = await repairSystem(profile, {
      dryRun: body["dryRun"] === true,
      createBackupFirst: body["createBackupFirst"] === true,
      ...(actionIds ? { actionIds } : {})
    });
    sendJson(res, 200, result);
    return true;
  }

  if (method === "POST" && pathname === "/api/maintenance/factory-plugins") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const pluginId = typeof body["pluginId"] === "string" && body["pluginId"].trim() ? body["pluginId"].trim() : undefined;
    const all = body["all"] === true || !pluginId;
    try {
      const result = await restoreFactoryPlugins(profile, all ? { all: true } : { pluginId });
      // 若 pluginManager 在线，同步重新启用被恢复的原厂插件
      if (deps.pluginManager) {
        for (const id of result.restoredPlugins) {
          const rec = deps.pluginManager.getPlugin(id);
          if (rec && !rec.enabled) {
            await deps.pluginManager.enablePlugin(id).catch(() => undefined);
          }
        }
      }
      sendJson(res, 200, result);
    } catch (err: unknown) {
      throw new HttpError(400, err instanceof Error ? err.message : "恢复原厂插件失败");
    }
    return true;
  }

  if (method === "GET" && pathname === "/api/maintenance/backups") {
    sendJson(res, 200, { backupsDir: profile.backupsDir, backups: await listBackups(profile) });
    return true;
  }

  if (method === "POST" && pathname === "/api/maintenance/backups") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    try {
      const created = await createBackup(profile, {
        categories: parseCategoryList(body["categories"]),
        includeEncryptedCredentials: body["includeEncryptedCredentials"] === true,
        passphrase: typeof body["passphrase"] === "string" ? body["passphrase"] : undefined
      });
      sendJson(res, 200, created);
    } catch (err: unknown) {
      throw new HttpError(400, err instanceof Error ? err.message : "创建备份失败");
    }
    return true;
  }

  if (method === "POST" && pathname === "/api/maintenance/backups/preview") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const backupPath = typeof body["backupPath"] === "string" ? body["backupPath"].trim() : "";
    if (!backupPath) throw new HttpError(400, "缺少 backupPath");
    sendJson(
      res,
      200,
      await previewRestore(profile, backupPath, {
        categories: parseCategoryList(body["categories"])
      })
    );
    return true;
  }

  if (method === "POST" && pathname === "/api/maintenance/backups/restore") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const backupPath = typeof body["backupPath"] === "string" ? body["backupPath"].trim() : "";
    if (!backupPath) throw new HttpError(400, "缺少 backupPath");
    const rawStrategy = body["conflictStrategy"];
    const conflictStrategy: RestoreConflictStrategy =
      rawStrategy === "skip" || rawStrategy === "rename" ? rawStrategy : "overwrite";
    const result = await restoreBackup(profile, backupPath, {
      categories: parseCategoryList(body["categories"]),
      conflictStrategy,
      restoreCredentials: body["restoreCredentials"] === true,
      passphrase: typeof body["passphrase"] === "string" ? body["passphrase"] : undefined
    });
    sendJson(res, result.ok ? 200 : 400, result);
    return true;
  }

  if (method === "POST" && pathname === "/api/maintenance/clean") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const categories = parseCategoryList(body["categories"]);
    if (!categories || categories.length === 0) {
      throw new HttpError(400, "请至少选择一个清理分类");
    }
    sendJson(res, 200, await cleanCategories(profile, categories));
    return true;
  }

  if (method === "POST" && pathname === "/api/maintenance/reset/preview") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const level = body["level"];
    if (level !== "factory-plugins" && level !== "default-settings" && level !== "full-reset") {
      throw new HttpError(400, "level 仅支持 factory-plugins | default-settings | full-reset");
    }
    sendJson(
      res,
      200,
      await previewFactoryReset(profile, {
        level: level as FactoryResetLevel,
        clearSessions: body["clearSessions"] === true,
        clearCredentials: body["clearCredentials"] === true,
        clearArtifacts: body["clearArtifacts"] === true
      })
    );
    return true;
  }

  if (method === "POST" && pathname === "/api/maintenance/reset/execute") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const level = body["level"];
    if (level !== "factory-plugins" && level !== "default-settings" && level !== "full-reset") {
      throw new HttpError(400, "level 仅支持 factory-plugins | default-settings | full-reset");
    }
    const result = await executeFactoryReset(profile, {
      level: level as FactoryResetLevel,
      confirm: body["confirm"] === true,
      backupFirst: body["backupFirst"] === true,
      clearSessions: body["clearSessions"] === true,
      clearCredentials: body["clearCredentials"] === true,
      clearArtifacts: body["clearArtifacts"] === true
    });
    sendJson(res, result.ok ? 200 : 400, result);
    return true;
  }

  return false;
}
