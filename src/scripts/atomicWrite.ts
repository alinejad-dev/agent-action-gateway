// Replaces a file (for example .env) without ever leaving it half-written (admin tools only).
// The text goes into "<path>.tmp" first, then a rename puts it in place in one step:
// a crash in the middle leaves either the old file or the new one, never a mix.
// For .env the temporary file is ".env.tmp", which .gitignore covers with ".env.*".
import { renameSync, rmSync, writeFileSync } from 'node:fs';

export function writeFileAtomically(path: string, text: string): void {
  const tempPath = `${path}.tmp`;
  try {
    writeFileSync(tempPath, text, 'utf8');
    renameSync(tempPath, path);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Keep the original error; a leftover .tmp file is harmless.
    }
    throw error;
  }
}