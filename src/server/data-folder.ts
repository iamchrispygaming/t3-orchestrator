import { lstatSync, realpathSync } from 'node:fs';
import { appendFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const DATA_FOLDER_ENV = 'T3O_DATA_DIR';

// The per-user data folder, outside the Orchestrator's clone:
// `%LOCALAPPDATA%/t3o` on Windows, `~/.local/share/t3o` elsewhere, or `T3O_DATA_DIR`
// (made absolute, so git commands run from other folders still find it).
export function resolveDataFolder(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const override = env[DATA_FOLDER_ENV];
  if (override) return resolve(override);
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 't3o');
  return join(home, '.local', 'share', 't3o');
}

// The layout inside the data folder:
//   t3o.db
//   repos/<owner>/<repo>/{git,work/<issue#>,scratch/<issue#>}   (see folderName)
//   logs/<run-id>.jsonl
export function repoFolder(dataFolder: string, owner: string, name: string): string {
  return join(dataFolder, 'repos', folderName(owner), folderName(name));
}

// Windows device names, reserved with any extension: `con`, `aux.js`, `com1.txt`.
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/;

// A folder name for one part of a GitHub owner/repo that every OS accepts. Lowercased,
// since GitHub ignores case and so do the default Windows and macOS filesystems. A
// device name gets a `%` in front, and trailing dots (Windows drops them) become `%2e`.
// GitHub names never hold `%`, so two different repos never share a folder.
export function folderName(part: string): string {
  let folder = part.toLowerCase();
  const dots = /\.+$/.exec(folder)?.[0].length ?? 0;
  folder = folder.slice(0, folder.length - dots) + '%2e'.repeat(dots);
  return DEVICE_NAME.test(folder) ? `%${folder}` : folder;
}

export function runLogPath(dataFolder: string, runId: number): string {
  return join(dataFolder, 'logs', `${runId}.jsonl`);
}

// Verify the deepest existing ancestor as well as the requested path. This
// catches Windows junctions and symlinks even if the leaf hasn't been created.
// Require the expected location so a link cannot redirect to a different repo
// or managed directory within the data folder either.
export function assertDataPath(dataFolder: string, path: string): void {
  const inside = relative(dataFolder, path);
  if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) {
    throw new Error(`Path is outside the data folder: ${path}`);
  }
  const root = realpathSync.native(dataFolder);
  let existing = resolve(path);
  while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
  const expected = resolve(root, relative(dataFolder, existing));
  if (relative(expected, realpathSync.native(existing)) !== '') {
    throw new Error(`Path resolves away from its expected location: ${path}`);
  }
}

// One line of a Run's raw Agent output.
export async function appendRunLog(dataFolder: string, runId: number, event: unknown): Promise<void> {
  const path = runLogPath(dataFolder, runId);
  assertDataPath(dataFolder, path);
  await mkdir(dirname(path), { recursive: true });
  assertDataPath(dataFolder, path);
  await appendFile(path, `${JSON.stringify(event)}
`);
}

export async function deleteRunLogs(dataFolder: string, runIds: number[]): Promise<void> {
  for (const runId of runIds) {
    const path = runLogPath(dataFolder, runId);
    assertDataPath(dataFolder, path);
    await rm(path, { force: true });
  }
}

export function plannerLogPath(dataFolder: string, planId: number): string {
  return join(dataFolder, 'logs', `planner-${planId}.jsonl`);
}

// One line of a Plan's raw Planner output, across all its turns.
export async function appendPlannerLog(dataFolder: string, planId: number, event: unknown): Promise<void> {
  const path = plannerLogPath(dataFolder, planId);
  assertDataPath(dataFolder, path);
  await mkdir(dirname(path), { recursive: true });
  assertDataPath(dataFolder, path);
  await appendFile(path, `${JSON.stringify(event)}
`);
}

export async function deletePlannerLog(dataFolder: string, planId: number): Promise<void> {
  const path = plannerLogPath(dataFolder, planId);
  assertDataPath(dataFolder, path);
  await rm(path, { force: true });
}

// Count files without following symlinks out of the data folder. A Run or
// housekeeping can delete an entry while the scan is in progress.
export async function dataFolderSize(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    if (info.isFile()) return info.size;
    if (!info.isDirectory()) return 0;
    let bytes = 0;
    for (const name of await readdir(path)) bytes += await dataFolderSize(join(path, name));
    return bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}
