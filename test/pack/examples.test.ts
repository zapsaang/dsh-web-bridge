import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

// T-P5: deployment examples are repository-only, so a static gate keeps them
// pointed at the same socket path and authority as examples/overlay.example.yml
// and keeps the required TLS/auth/streaming directives in place.
test('T-P5: deployment examples stay consistent with the example overlay', () => {
  // Given / When
  const result = spawnSync(process.execPath, ['scripts/check-examples.mjs'], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  // Then
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS: deployment examples/);
});

const negativeCases = [
  {
    name: 'an example that no longer preserves Host',
    mutate(dir: string) {
      const nginx = join(dir, 'examples/nginx.conf');
      writeFileSync(nginx, readFileSync(nginx, 'utf8')
        .replace('proxy_set_header Host $http_host;', 'proxy_set_header Host $host;'));
    },
    error: /ERR_EXAMPLES: nginx must preserve the exact Host/,
  },
  {
    name: 'cookieMaxAgeDays on Connection instead of the required Token config',
    mutate(dir: string) {
      const overlay = join(dir, 'examples/overlay.example.yml');
      const withoutToken = readFileSync(overlay, 'utf8')
        .split(/(?=^- id: )/m)
        .filter((row) => !row.startsWith('- id: authentication-token\n'))
        .join('');
      const trustedHosts = `    trustedHosts: !!js "['dsh.example.com', ...ctx.webStartup.trustedHosts]"`;
      const withCookieOnConnection = withoutToken.replace(
        trustedHosts,
        `${trustedHosts}\n    cookieMaxAgeDays: 30`,
      );
      assert.notEqual(withCookieOnConnection, withoutToken, 'the negative fixture moves cookieMaxAgeDays');
      writeFileSync(overlay, `${withCookieOnConnection}
- id: authentication-token
  name: '@deepseek-ai/dsh-host-authentication-token'
  config:
    browserLogout: revoke
    logoutCloseTimeoutMs: 3000
`);
    },
    error: /ERR_EXAMPLES: overlay cookieMaxAgeDays must be on the authentication-token row/,
  },
] as const;

// Negative controls: drifted deployment configuration must fail closed.
for (const fixture of negativeCases) {
  test(`T-P5b: the example gate rejects ${fixture.name}`, () => {
    // Given a throwaway workspace copy with degraded configuration
    const dir = mkdtempSync(join(tmpdir(), 'dsh-examples-'));
    try {
      cpSync('examples', join(dir, 'examples'), { recursive: true });
      cpSync('README.md', join(dir, 'README.md'));
      cpSync('package.json', join(dir, 'package.json'));
      fixture.mutate(dir);
      // When the gate runs against that copy
      const result = spawnSync(process.execPath, [resolve('scripts/check-examples.mjs')], {
        cwd: dir, encoding: 'utf8', timeout: 30_000,
      });
      // Then it fails closed with the exact requirement named
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, fixture.error);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
