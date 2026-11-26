import { AppIdSchema } from '../../shared/state.ts';
import type { Credentials } from '../store/secret-store.ts';

/** Validate identity before probing; the caller must recheck duplicates atomically on publication. */
export async function preflightImport(credentials: Credentials, existingAppIds: readonly string[], probe: (credentials: Credentials) => Promise<string>): Promise<string> {
  if (!AppIdSchema.safeParse(credentials.appId).success || !credentials.appSecret.trim()) throw new Error('Invalid app credentials');
  if (existingAppIds.some(id => id.toLowerCase() === credentials.appId.toLowerCase())) throw new Error('Duplicate application ID');
  return probe(credentials);
}
