import * as fs from 'fs'
import * as path from 'path'
import { getAppDir } from './utils'
import type { ProcessorType } from './processors/ProcessorFactory'

export interface Config {
  interval?: number
  processorType?: ProcessorType
}

const DEFAULT_CONFIG: Required<Config> = {
  interval: 200,  // 200ms - best balance per experiments
  processorType: 'pipe-pane'  // Event-driven via tmux pipe-pane (near-instant)
}

function getConfigPath(): string {
  return path.join(getAppDir(), 'config.json')
}

export function loadConfig(): Required<Config> {
  const configPath = getConfigPath()

  if (!fs.existsSync(configPath)) {
    return DEFAULT_CONFIG
  }

  try {
    const raw = fs.readFileSync(configPath, 'utf-8')
    const parsed = JSON.parse(raw) as Config

    // Merge with defaults
    return {
      ...DEFAULT_CONFIG,
      ...parsed
    }
  } catch (error) {
    console.warn('⚠️  Failed to load config, using defaults')
    return DEFAULT_CONFIG
  }
}

export function saveConfig(config: Partial<Config>): void {
  const configPath = getConfigPath()
  const current = loadConfig()

  // Merge with current config
  const updated = {
    ...current,
    ...config
  }

  fs.writeFileSync(configPath, JSON.stringify(updated, null, 2), 'utf-8')
}

export function validateInterval(interval: number): number {
  // Minimum: 10ms
  if (interval < 10) {
    console.warn('⚠️  Interval too low! Minimum is 10ms. Using 10ms.')
    return 10
  }

  // Maximum: 10000ms (10 seconds)
  if (interval > 10000) {
    console.warn('⚠️  Interval too high! Maximum is 10000ms. Using 10000ms.')
    return 10000
  }

  // Warn for extreme values
  if (interval < 50) {
    console.warn(`⚠️  Fast interval (${interval}ms) may use high CPU!`)
  }

  return interval
}

export function getInterval(): number {
  const config = loadConfig()
  return validateInterval(config.interval)
}

export function setInterval(interval: number): void {
  const validated = validateInterval(interval)
  saveConfig({ interval: validated })
}

export function resetConfig(): void {
  const configPath = getConfigPath()

  if (fs.existsSync(configPath)) {
    fs.unlinkSync(configPath)
  }

  console.log('✅ Config reset to defaults')
}

export function getProcessorType(): ProcessorType {
  const config = loadConfig()
  return config.processorType
}

export function setProcessorType(type: ProcessorType): void {
  saveConfig({ processorType: type })
}

export function showConfig(): void {
  const config = loadConfig()
  const configPath = getConfigPath()
  const exists = fs.existsSync(configPath)

  console.log('Configuration')
  console.log('='.repeat(50))
  console.log()
  console.log(`Config file: ${configPath}`)
  console.log(`Status: ${exists ? 'exists' : 'using defaults'}`)
  console.log()
  console.log('Settings:')
  console.log(`  interval: ${config.interval}ms`)
  console.log(`  processorType: ${config.processorType}`)
  console.log()
  console.log('Processor types:')
  console.log('  • pipe-pane         - Event-driven via tmux pipe-pane (near-instant) [default]')
  console.log('  • optimized-capture - Smart adaptive polling (1-10s, low CPU)')
  console.log()
  console.log('Interval values:')
  console.log('  • 100ms - Very responsive (~15% CPU)')
  console.log('  • 200ms - Fast, most efficient (~12% CPU) [default]')
  console.log('  • 500ms - Balanced (~14% CPU)')
  console.log('  • 1000ms - Conservative (~13% CPU)')
}
