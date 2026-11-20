import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";

export async function atomicWrite(destination: string, contents: string) {
  const temporary = destination + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
