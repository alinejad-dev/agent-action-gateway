import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeFileAtomically } from '../src/scripts/atomicWrite.js';

// Real files in a fresh temporary folder per test (never the project's .env).
function folder(): string {
  return mkdtempSync(join(tmpdir(), 'gateway-atomic-'));
}

describe('writeFileAtomically', () => {
  it('creates the file and leaves no temporary file behind', () => {
    const dir = folder();
    const path = join(dir, '.env');
    writeFileAtomically(path, 'A=1\n');
    expect(readFileSync(path, 'utf8')).toBe('A=1\n');
    expect(readdirSync(dir)).toEqual(['.env']);
  });

  it('replaces an existing file byte for byte (CRLF and no final line ending kept)', () => {
    const dir = folder();
    const path = join(dir, '.env');
    writeFileSync(path, 'OLD=1\n');
    writeFileAtomically(path, 'A=1\r\nB=2');
    expect(readFileSync(path, 'utf8')).toBe('A=1\r\nB=2');
    expect(readdirSync(dir)).toEqual(['.env']);
  });

  it('writes through "<path>.tmp" and replaces a leftover temporary file', () => {
    const dir = folder();
    const path = join(dir, '.env');
    writeFileSync(`${path}.tmp`, 'LEFTOVER=1\n');
    writeFileAtomically(path, 'A=1\n');
    expect(readFileSync(path, 'utf8')).toBe('A=1\n');
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });

  it('when the rename fails: throws the original error, removes the temporary file, keeps the target', () => {
    const dir = folder();
    const path = join(dir, 'target');
    mkdirSync(join(path, 'inside'), { recursive: true }); // a folder with content cannot be replaced by a file
    let caught: unknown;
    try {
      writeFileAtomically(path, 'A=1\n');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as NodeJS.ErrnoException).syscall).toBe('rename');
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(readdirSync(path)).toEqual(['inside']);
  });

  it('when the temporary file cannot be written: throws and creates nothing', () => {
    const dir = folder();
    const path = join(dir, 'missing-folder', '.env');
    expect(() => writeFileAtomically(path, 'A=1\n')).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });
});