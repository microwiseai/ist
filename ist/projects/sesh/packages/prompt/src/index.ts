/**
 * @ist/sesh-prompt
 * Prompt template management for @ist/sesh ecosystem
 */

// Frontmatter parsing
export {
  parseFrontmatter,
  serializeFrontmatter,
  type FrontmatterResult,
} from './frontmatter';

// Template variable substitution
export { substituteVariables } from './template';

// Prompt CRUD operations
export {
  promptExists,
  getPrompt,
  getPromptWithFallback,
  savePrompt,
  deletePrompt,
  listPrompts,
  listAllPrompts,
  getPromptWithVariables,
  getConfigVariables,
  type PromptWithScope,
} from './prompt';

// CLI command handlers
export { handlePrompt, type PromptCommandOptions } from './commands';
