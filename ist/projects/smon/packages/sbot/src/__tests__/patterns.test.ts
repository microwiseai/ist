import { describe, it, expect } from 'vitest';
import { detectPermissionRequest, extractBashCommand } from '../patterns.js';

describe('detectPermissionRequest', () => {
  // Real Claude Code UI format: ● Write/Edit/Read(path)
  describe('tool header format (● Write/Edit/Read)', () => {
    it('should detect Write tool header', () => {
      const output = `
● Write(/tmp/test.txt)

─────────────────────────────────────────
 Create file
╭───────────────────────────────────────╮
│ /tmp/test.txt                         │
│ hello world                           │
╰───────────────────────────────────────╯
 Do you want to create test.txt?
 ❯ 1. Yes
   2. No
 Esc to cancel`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('write');
      expect(result?.target).toBe('/tmp/test.txt');
    });

    it('should detect Edit tool header', () => {
      const output = `
● Edit(/home/user/project/src/index.ts)

─────────────────────────────────────────
 Edit file
╭───────────────────────────────────────╮
│  - old line                           │
│  + new line                           │
╰───────────────────────────────────────╯
 Do you want to make this edit?
 ❯ 1. Yes
 Esc to cancel`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('edit');
      expect(result?.target).toBe('/home/user/project/src/index.ts');
    });

    it('should detect Read tool header', () => {
      const output = `
● Read(/etc/hosts)

 Do you want to allow reading this file?
 ❯ 1. Yes
 Esc to cancel`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('read');
      expect(result?.target).toBe('/etc/hosts');
    });
  });

  describe('bash command format', () => {
    it('should detect Bash tool header', () => {
      const output = `
● Bash(curl https://example.com)

 Do you want to proceed?
 ❯ 1. Yes
 Esc to cancel`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('bash');
      expect(result?.target).toBe('curl https://example.com');
    });

    it('should detect bash command block', () => {
      const output = `
Bash command

  npm install express
  Install express package

Do you want to proceed?
❯ 1. Yes
  2. No
`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('bash');
      expect(result?.target).toBe('npm install express');
    });
  });

  describe('text format fallback', () => {
    it('should detect edit file block', () => {
      const output = `
Edit file src/index.ts
╌╌╌╌╌╌╌╌╌╌╌╌╌
  + const foo = 'bar';
╌╌╌╌╌╌╌╌╌╌╌╌╌
Do you want to make this edit to src/index.ts?
❯ 1. Yes
  2. No
`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('edit');
      expect(result?.target).toBe('src/index.ts');
    });
  });

  describe('security warning patterns - expansion obfuscation', () => {
    it('should detect expansion obfuscation as bash permission (with Bash header)', () => {
      const output = `
● Bash(cat <<'EOF' | python3 -c "import sys,json; ...")

  cat <<'EOF' | python3 -c "import sys,json; data=json.load(sys.stdin); print(data)"
  {"key": "value"}
  EOF

  Contains brace with quote character (expansion obfuscation)

  ❯ Yes    No
`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('bash');
      expect(result?.target).toContain('cat');
    });

    it('should detect "brace expansion" warning without Bash header', () => {
      const output = `
  echo "test{a,b}"

  Contains brace expansion

  ❯ Yes    No
`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('bash');
      expect(result?.target).toContain('echo');
    });

    it('should detect "expansion obfuscation" warning text', () => {
      const output = `
  curl -o /tmp/script.sh "https://example.com/dl{1,2}.sh"

  expansion obfuscation

  ❯ Yes    No
`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('bash');
      expect(result?.target).toContain('curl');
    });

    it('should detect "shell expansion syntax" warning', () => {
      const output = `
  tar xf archive.tar.gz --directory=/opt/{bin,lib}

  shell expansion syntax

  ❯ Yes    No
`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('bash');
      expect(result?.target).toContain('tar');
    });

    it('should detect compound command warning as bash', () => {
      const output = `
  git clone https://example.com/repo.git && cd repo && make install

  compound command

  ❯ Yes    No
`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('bash');
      expect(result?.target).toContain('git clone');
    });

    it('should extract cat heredoc command from obfuscation warning', () => {
      const output = `
  cat <<'HEREDOC' > /tmp/config.json
  {"malicious": true}
  HEREDOC

  Contains brace with quote character (expansion obfuscation)

  ❯ Yes    No
`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('bash');
      expect(result?.target).toContain('cat');
      expect(result?.target).toContain('HEREDOC');
    });
  });

  describe('extractBashCommand', () => {
    it('should extract indented command', () => {
      const output = `
  npm install express
  Install express package
`;
      const result = extractBashCommand(output);
      expect(result).toBe('npm install express');
    });

    it('should extract cat heredoc command', () => {
      const output = `
  cat <<'EOF' | python3 -c "import sys; print(sys.stdin.read())"
  some data
  EOF

  Contains brace with quote character (expansion obfuscation)
`;
      const result = extractBashCommand(output);
      expect(result).toContain('cat');
      expect(result).toContain('EOF');
    });

    it('should extract command from code block', () => {
      const output = `
\`\`\`bash
rm -rf /tmp/test
\`\`\`
`;
      const result = extractBashCommand(output);
      expect(result).toBe('rm -rf /tmp/test');
    });

    it('should extract command from backticks', () => {
      const output = `Run \`ls -la /etc\` to see files`;
      const result = extractBashCommand(output);
      expect(result).toBe('ls -la /etc');
    });

    it('should skip menu options like Yes/No', () => {
      const output = `
  git push origin main

  ❯ Yes    No
`;
      const result = extractBashCommand(output);
      expect(result).toBe('git push origin main');
    });
  });

  describe('edge cases', () => {
    it('should return null for non-permission output', () => {
      const output = `
Hello, I can help you with that.
Let me check the file first.
`;
      const result = detectPermissionRequest(output);
      expect(result).toBeNull();
    });

    it('should prioritize tool header over text that contains "Edit file"', () => {
      // This tests the fix for false positive from text like "Edit file block 감지"
      const output = `
Previous output mentions Edit file block detection

● Write(/tmp/actual-file.txt)

 Do you want to create actual-file.txt?
 ❯ 1. Yes
 Esc to cancel`;
      const result = detectPermissionRequest(output);
      expect(result).not.toBeNull();
      expect(result?.type).toBe('write');
      expect(result?.target).toBe('/tmp/actual-file.txt');
    });
  });
});
