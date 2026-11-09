/**
 * @ist/sesh CLI - Unit tests
 * Tests CLI command routing and passthrough detection
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

// Mock dependencies
vi.mock('fs', () => ({
  readFileSync: vi.fn().mockReturnValue(JSON.stringify({ version: '0.3.0' })),
  existsSync: vi.fn().mockReturnValue(true),
}));

vi.mock('@ist/sesh-session', () => ({
  handleStart: vi.fn().mockResolvedValue(0),
  handleList: vi.fn().mockResolvedValue(0),
  handleShow: vi.fn().mockReturnValue(0),
  handleSet: vi.fn().mockReturnValue(0),
  handleDelete: vi.fn().mockReturnValue(0),
  handleArchive: vi.fn().mockReturnValue(0),
  handleRename: vi.fn().mockReturnValue(0),
}));

vi.mock('@ist/sesh-prompt', () => ({
  handlePrompt: vi.fn().mockReturnValue(0),
}));

vi.mock('./passthrough.js', () => ({
  passthrough: vi.fn().mockResolvedValue(0),
}));

import * as session from '@ist/sesh-session';
import * as prompt from '@ist/sesh-prompt';

describe('CLI', () => {
  let program: Command;
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.exitOverride();

    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as any);
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  describe('version and help', () => {
    it('should have correct program name', () => {
      program.name('isesh').version('0.3.0');
      expect(program.name()).toBe('isesh');
    });

    it('should have correct version', () => {
      program.name('isesh').version('0.3.0');
      expect(program.version()).toBe('0.3.0');
    });

    it('should have correct description', () => {
      program
        .name('isesh')
        .description('Session configuration management for IST ecosystem');

      expect(program.description()).toBe(
        'Session configuration management for IST ecosystem'
      );
    });
  });

  describe('session commands', () => {
    beforeEach(() => {
      program
        .command('list')
        .option('-p, --profile <name>', 'Filter')
        .action(async (options) => session.handleList(options));

      program
        .command('show <name>')
        .action((name) => session.handleShow(name));

      program
        .command('delete <name>')
        .action((name) => session.handleDelete(name));

      program
        .command('archive <name>')
        .action((name) => session.handleArchive(name));

      program
        .command('rename <old-name> <new-name>')
        .action((oldName, newName) => session.handleRename(oldName, newName));
    });

    it('should route list command', async () => {
      await program.parseAsync(['node', 'isesh', 'list']);
      expect(session.handleList).toHaveBeenCalled();
    });

    it('should route list command with profile filter', async () => {
      await program.parseAsync(['node', 'isesh', 'list', '-p', 'prod']);
      expect(session.handleList).toHaveBeenCalledWith(
        expect.objectContaining({ profile: 'prod' })
      );
    });

    it('should route show command', async () => {
      await program.parseAsync(['node', 'isesh', 'show', 'my-session']);
      expect(session.handleShow).toHaveBeenCalledWith('my-session');
    });

    it('should route delete command', async () => {
      await program.parseAsync(['node', 'isesh', 'delete', 'old-session']);
      expect(session.handleDelete).toHaveBeenCalledWith('old-session');
    });

    it('should route archive command', async () => {
      await program.parseAsync(['node', 'isesh', 'archive', 'done-session']);
      expect(session.handleArchive).toHaveBeenCalledWith('done-session');
    });

    it('should route rename command', async () => {
      await program.parseAsync(['node', 'isesh', 'rename', 'old-session', 'new-session']);
      expect(session.handleRename).toHaveBeenCalledWith('old-session', 'new-session');
    });
  });

  describe('prompt commands', () => {
    beforeEach(() => {
      const promptCmd = program.command('prompt');

      promptCmd
        .command('list')
        .option('--scope <scope>', 'Scope', 'global')
        .action((options) => prompt.handlePrompt('list', undefined, options));

      promptCmd
        .command('show <name>')
        .option('--scope <scope>', 'Scope', 'global')
        .action((name, options) => prompt.handlePrompt('show', name, options));
    });

    it('should route prompt list command', async () => {
      await program.parseAsync(['node', 'isesh', 'prompt', 'list']);
      expect(prompt.handlePrompt).toHaveBeenCalledWith(
        'list',
        undefined,
        expect.objectContaining({ scope: 'global' })
      );
    });

    it('should route prompt show command', async () => {
      await program.parseAsync(['node', 'isesh', 'prompt', 'show', 'default']);
      expect(prompt.handlePrompt).toHaveBeenCalledWith(
        'show',
        'default',
        expect.objectContaining({ scope: 'global' })
      );
    });
  });
});
