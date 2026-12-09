import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function writeFileAtomic(
  target: string,
  data: Buffer | string,
  mode?: number
): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.lincode-tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(temp, data, { flag: "wx", ...(mode === undefined ? {} : { mode }) });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
