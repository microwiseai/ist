export {
  resolveUserSettingsPath,
  SERVER_DATA_FOLDER,
  variantDirName,
  type VSCodeVariant,
  type ResolveOptions,
} from './paths.js'

export {
  ensureVSCodeUserSetting,
  ensureVSCodeUserSettings,
  ensureVSCodeUserSettingIfAbsent,
  type IfAbsentResult,
  type IfAbsentStatus,
  type InjectOptions,
  type InjectResult,
  type InjectManyResult,
} from './inject.js'

export {
  ensureTerminalTabsTitleSequence,
  ensureTerminalTabTitleForCurrentVSCode,
  type AutoTabTitleOptions,
  type AutoTabTitleResult,
  type TabTitleTargetResult,
  TERMINAL_TABS_TITLE_KEY,
  TERMINAL_TABS_TITLE_SEQUENCE,
} from './presets.js'

export {
  detectVSCodeTargets,
  detectVSCodeTargetsAsync,
  detectVariant,
  type DetectOptions,
  type DetectAsyncOptions,
  type SettingsTarget,
  type SettingsTargetKind,
  type VSCodeDetection,
  type VSCodeHostKind,
} from './detect.js'

export {
  findServerDataDir,
  findServerDataDirInEnv,
  dataDirFromLogsPath,
  readProcessAncestry,
  type AncestryOptions,
} from './ancestry.js'
