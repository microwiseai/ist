import * as fs from 'fs'
import * as path from 'path'
import { FileSystemRegistry, FileSystemRegistryOptions } from './registry/FileSystemRegistry'
import { ISessionRegistry } from './registry/ISessionRegistry'

/**
 * Workspace config for project-specific settings
 * Stored in .logsession.config.json
 */
export interface WorkspaceConfig {
  basePath?: string
  prefix?: string
}

const CONFIG_FILENAME = '.logsession.config.json'

/**
 * Find workspace config file by walking up the directory tree
 * Starts from current directory and goes up to root
 */
export function findWorkspaceConfig(startDir: string = process.cwd()): string | null {
  let currentDir = path.resolve(startDir)
  const root = path.parse(currentDir).root

  while (true) {
    const configPath = path.join(currentDir, CONFIG_FILENAME)

    if (fs.existsSync(configPath)) {
      return configPath
    }

    // Reached root
    if (currentDir === root) {
      return null
    }

    // Go up one directory
    currentDir = path.dirname(currentDir)
  }
}

/**
 * Load workspace config from file
 */
export function loadWorkspaceConfig(configPath: string): WorkspaceConfig | null {
  try {
    const raw = fs.readFileSync(configPath, 'utf-8')
    const parsed = JSON.parse(raw) as WorkspaceConfig
    return parsed
  } catch (error) {
    console.warn(`⚠️  Failed to load workspace config: ${configPath}`)
    return null
  }
}

/**
 * Create registry based on workspace config
 * If no workspace config found, returns default registry
 */
export function createRegistryFromWorkspace(startDir: string = process.cwd()): ISessionRegistry {
  const configPath = findWorkspaceConfig(startDir)

  if (!configPath) {
    // No workspace config, use default
    return new FileSystemRegistry()
  }

  const config = loadWorkspaceConfig(configPath)

  if (!config || (!config.basePath && !config.prefix)) {
    // Empty or invalid config, use default
    return new FileSystemRegistry()
  }

  // Workspace config found - both basePath and prefix are required
  if (!config.basePath || !config.prefix) {
    console.error('❌ Invalid workspace config: both basePath and prefix are required')
    console.error(`   Config file: ${configPath}`)
    process.exit(1)
  }

  // Resolve basePath relative to config file location
  const configDir = path.dirname(configPath)
  const absoluteBasePath = path.resolve(configDir, config.basePath)

  const options: FileSystemRegistryOptions = {
    basePath: absoluteBasePath,
    prefix: config.prefix
  }

  console.log(`📁 Using workspace config: ${configPath}`)
  console.log(`   Base path: ${absoluteBasePath}`)
  console.log(`   Prefix: ${config.prefix}`)

  return new FileSystemRegistry(options)
}

/**
 * Show current workspace config info
 */
export function showWorkspaceConfig(startDir: string = process.cwd()): void {
  const configPath = findWorkspaceConfig(startDir)

  console.log('Workspace Configuration')
  console.log('='.repeat(50))
  console.log()

  if (!configPath) {
    console.log('No workspace config found (.logsession.config.json)')
    console.log('Using default registry: ~/.ist/')
    console.log()
    console.log('To create workspace config:')
    console.log('  Create .logsession.config.json in your project root:')
    console.log('  {')
    console.log('    "basePath": "./.sessions",')
    console.log('    "prefix": "myproject"')
    console.log('  }')
    return
  }

  console.log(`Config file: ${configPath}`)

  const config = loadWorkspaceConfig(configPath)

  if (!config) {
    console.log('Status: Failed to load')
    return
  }

  console.log('Status: Active')
  console.log()
  console.log('Settings:')
  console.log(`  basePath: ${config.basePath}`)
  console.log(`  prefix: ${config.prefix}`)

  if (config.basePath && config.prefix) {
    const configDir = path.dirname(configPath)
    const absoluteBasePath = path.resolve(configDir, config.basePath)
    console.log()
    console.log('Resolved:')
    console.log(`  Absolute path: ${absoluteBasePath}`)
    console.log(`  Tmux prefix: ${config.prefix}-`)
  }
}
