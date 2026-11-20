import { UserFacingError } from "../../shared/errors.ts";

export async function within<T>(operation: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new UserFacingError("PASEO_UNAVAILABLE")), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
