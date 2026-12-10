import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadChannelCredentials } from '../grpc/credentials';

const GEN_CERTS = path.resolve(__dirname, '../../../scripts/gen-dev-certs.sh');

describe('gRPC channel credentials', () => {
  let certDir: string;

  before(() => {
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-certs-'));
    execFileSync(GEN_CERTS, [certDir], { stdio: 'ignore' });
  });

  after(() => {
    fs.rmSync(certDir, { recursive: true, force: true });
  });

  const tlsEnv = (dir: string) => ({
    GRPC_CA_CERT: path.join(dir, 'ca.pem'),
    GRPC_CLIENT_CERT: path.join(dir, 'client.pem'),
    GRPC_CLIENT_KEY: path.join(dir, 'client.key'),
  });

  test('builds secure mTLS credentials from env cert paths', () => {
    const warnings: string[] = [];
    const creds = loadChannelCredentials(tlsEnv(certDir), (m) => warnings.push(m));
    assert.equal(creds._isSecure(), true);
    assert.deepEqual(warnings, []);
  });

  test('refuses to fall back to plaintext when cert files are missing', () => {
    const missing = path.join(certDir, 'does-not-exist');
    assert.throws(
      () => loadChannelCredentials(tlsEnv(missing), () => {}),
      /gen-dev-certs\.sh/
    );
  });

  test('uses plaintext only with GRPC_INSECURE=1 and logs a warning', () => {
    const warnings: string[] = [];
    const creds = loadChannelCredentials({ GRPC_INSECURE: '1' }, (m) => warnings.push(m));
    assert.equal(creds._isSecure(), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /PLAINTEXT/);
  });

  test('treats values other than exactly "1" as not insecure', () => {
    const missing = path.join(certDir, 'does-not-exist');
    for (const value of ['true', 'yes', '0', '']) {
      assert.throws(() =>
        loadChannelCredentials({ ...tlsEnv(missing), GRPC_INSECURE: value }, () => {})
      );
    }
  });
});
