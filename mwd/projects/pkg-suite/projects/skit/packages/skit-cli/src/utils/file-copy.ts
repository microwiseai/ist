import { copyFile, mkdir, readFile, writeFile, readdir, cp } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import type {
  SkitManifest,
  FileComponentType,
  InstallResult,
  InstallSummary,
  PermissionPacksJson,
  PackData,
  InstallableComponentType,
  SkitProfileComponent,
} from '../types/skit.js';
import { PERMISSION_PACKS_PATH, PROFILE_PROMPTS_PATH } from '../types/skit.js';

/**
 * Expand ~ to home directory
 */
export function expandPath(path: string): string {
  if (path.startsWith('~/')) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

/**
 * Get install path for a component type
 */
export function getInstallPath(
  manifest: SkitManifest,
  componentType: FileComponentType,
  defaultPaths: Record<FileComponentType, string>
): string {
  const customPath = manifest.install?.[componentType];
  const path = customPath || defaultPaths[componentType];
  return expandPath(path);
}

/**
 * Install a single component
 */
export async function installComponent(
  stagingDir: string,
  targetDir: string,
  componentFile: string,
  componentType: FileComponentType,
  componentName: string,
  plan = false
): Promise<InstallResult> {
  const sourcePath = join(stagingDir, componentFile);
  // Preserve nested folder structure: remove first folder (e.g., 'prompts/') and keep the rest
  const relativePath = componentFile.replace(/^[^/]+\//, '');
  const targetPath = join(targetDir, relativePath);
  if (plan) {
    return { component: { name: componentName, file: componentFile }, type: componentType, sourcePath, targetPath, success: true };
  }

  try {
    // Ensure target directory exists (including nested folders)
    await mkdir(dirname(targetPath), { recursive: true });

    // Copy file
    await copyFile(sourcePath, targetPath);

    return {
      component: { name: componentName, file: componentFile },
      type: componentType,
      sourcePath,
      targetPath,
      success: true,
    };
  } catch (error) {
    return {
      component: { name: componentName, file: componentFile },
      type: componentType,
      sourcePath,
      targetPath,
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Read and parse permission-packs.json, returns empty structure if not exists
 */
async function readPermissionPacks(): Promise<PermissionPacksJson> {
  const packsPath = expandPath(PERMISSION_PACKS_PATH);
  try {
    const content = await readFile(packsPath, 'utf-8');
    return JSON.parse(content) as PermissionPacksJson;
  } catch {
    // Return empty structure if file doesn't exist
    return { packs: {} };
  }
}

/**
 * Write permission-packs.json
 */
async function writePermissionPacks(data: PermissionPacksJson): Promise<void> {
  const packsPath = expandPath(PERMISSION_PACKS_PATH);
  await mkdir(dirname(packsPath), { recursive: true });
  await writeFile(packsPath, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Install a single pack by merging into permission-packs.json
 */
export async function installPack(
  stagingDir: string,
  packFile: string,
  packName: string,
  plan = false
): Promise<InstallResult> {
  const sourcePath = join(stagingDir, packFile);
  const targetPath = expandPath(PERMISSION_PACKS_PATH);
  if (plan) {
    return { component: { name: packName, file: packFile }, type: 'packs', sourcePath, targetPath, success: true };
  }

  try {
    // Read pack data from source file
    const packContent = await readFile(sourcePath, 'utf-8');
    const packData = JSON.parse(packContent) as PackData;

    // Read existing permission-packs.json
    const existingPacks = await readPermissionPacks();

    // Merge new pack
    existingPacks.packs[packName] = packData;

    // Write back
    await writePermissionPacks(existingPacks);

    return {
      component: { name: packName, file: packFile },
      type: 'packs',
      sourcePath,
      targetPath,
      success: true,
    };
  } catch (error) {
    return {
      component: { name: packName, file: packFile },
      type: 'packs',
      sourcePath,
      targetPath,
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Install a state directory (copies entire directory: state.json + *.md files)
 */
export async function installStateDirectory(
  stagingDir: string,
  targetBaseDir: string,
  stateDir: string,
  stateName: string,
  plan = false
): Promise<InstallResult> {
  const sourcePath = join(stagingDir, stateDir);
  const targetPath = join(targetBaseDir, stateName);
  if (plan) {
    return { component: { name: stateName, file: stateDir }, type: 'states', sourcePath, targetPath, success: true };
  }

  try {
    // Ensure target directory exists
    await mkdir(targetPath, { recursive: true });

    // Copy entire directory recursively
    await cp(sourcePath, targetPath, { recursive: true });

    return {
      component: { name: stateName, file: stateDir },
      type: 'states',
      sourcePath,
      targetPath,
      success: true,
    };
  } catch (error) {
    return {
      component: { name: stateName, file: stateDir },
      type: 'states',
      sourcePath,
      targetPath,
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Build map of prompt name -> profile name for scoped prompts
 */
function buildScopedPromptsMap(profiles: SkitProfileComponent[] | undefined): Map<string, string> {
  const scopedPrompts = new Map<string, string>();
  if (!profiles) return scopedPrompts;

  for (const profile of profiles) {
    if (profile.prompts) {
      for (const promptName of profile.prompts) {
        scopedPrompts.set(promptName, profile.name);
      }
    }
  }
  return scopedPrompts;
}

/**
 * Install all components from a manifest.
 *
 * `options.plan`: compute every component's target path WITHOUT touching the
 * filesystem (used for the shared-path conflict check before writing).
 */
export async function installAllComponents(
  manifest: SkitManifest,
  stagingDir: string,
  defaultPaths: Record<FileComponentType, string>,
  options: { plan?: boolean } = {}
): Promise<InstallSummary> {
  const plan = options.plan === true;
  const results: InstallResult[] = [];

  // Build map of scoped prompts (prompt name -> profile name)
  const scopedPrompts = buildScopedPromptsMap(manifest.components.profiles);

  // Install profiles
  const profiles = manifest.components.profiles;
  if (profiles && profiles.length > 0) {
    const targetDir = getInstallPath(manifest, 'profiles', defaultPaths);
    for (const profile of profiles) {
      const result = await installComponent(
        stagingDir,
        targetDir,
        profile.file,
        'profiles',
        profile.name,
        plan
      );
      results.push(result);
    }
  }

  // Install prompts (global or profile-scoped)
  const prompts = manifest.components.prompts;
  if (prompts && prompts.length > 0) {
    const globalPromptsDir = getInstallPath(manifest, 'prompts', defaultPaths);

    for (const prompt of prompts) {
      const scopedToProfile = scopedPrompts.get(prompt.name);

      let targetDir: string;
      if (scopedToProfile) {
        // Install to profile-specific directory
        targetDir = join(expandPath(PROFILE_PROMPTS_PATH), scopedToProfile);
      } else {
        // Install to global prompts directory
        targetDir = globalPromptsDir;
      }

      const result = await installComponent(
        stagingDir,
        targetDir,
        prompt.file,
        'prompts',
        prompt.name,
        plan
      );
      results.push(result);
    }
  }

  // Install packs (JSON merge into permission-packs.json)
  const packs = manifest.components.packs;
  if (packs && packs.length > 0) {
    for (const pack of packs) {
      const result = await installPack(stagingDir, pack.file, pack.name, plan);
      results.push(result);
    }
  }

  // Install states (directory copy to ~/.ist/state/profiles/)
  const states = manifest.components.states;
  if (states && states.length > 0) {
    const targetDir = getInstallPath(manifest, 'states', defaultPaths);
    for (const state of states) {
      const result = await installStateDirectory(
        stagingDir,
        targetDir,
        state.file,
        state.name,
        plan
      );
      results.push(result);
    }
  }

  const successCount = results.filter(r => r.success).length;

  return {
    packageName: manifest.name,
    version: manifest.version,
    results,
    totalComponents: results.length,
    successCount,
    failCount: results.length - successCount,
  };
}
