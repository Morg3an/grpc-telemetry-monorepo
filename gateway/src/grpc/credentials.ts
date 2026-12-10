import * as fs from 'fs';
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';

type Env = Record<string, string | undefined>;

// gateway/src/grpc (tsx) and gateway/dist/grpc (compiled) are both three levels below the repo root.
const REPO_ROOT = path.resolve(__dirname, '../../..');
const DEFAULT_CERT_DIR = path.join(REPO_ROOT, 'certs');

/** Resolve a cert path from env; relative paths are taken from the repo root. */
function resolveCertPath(value: string | undefined, defaultName: string): string {
  if (!value) return path.join(DEFAULT_CERT_DIR, defaultName);
  return path.isAbsolute(value) ? value : path.join(REPO_ROOT, value);
}

/**
 * Build channel credentials for the data-service connection.
 *
 * Mutual TLS is the default: the CA bundle verifies the server and the client
 * certificate/key authenticate the gateway. Plaintext is used only when
 * GRPC_INSECURE is exactly "1", and a warning is logged when it is.
 */
export function loadChannelCredentials(
  env: Env = process.env,
  warn: (message: string) => void = console.warn
): grpc.ChannelCredentials {
  if (env.GRPC_INSECURE === '1') {
    warn(
      '[gateway] WARNING: GRPC_INSECURE=1, connecting to data-service in PLAINTEXT ' +
        'without TLS. Use only for local debugging.'
    );
    return grpc.credentials.createInsecure();
  }

  const files = {
    GRPC_CA_CERT: resolveCertPath(env.GRPC_CA_CERT, 'ca.pem'),
    GRPC_CLIENT_KEY: resolveCertPath(env.GRPC_CLIENT_KEY, 'client.key'),
    GRPC_CLIENT_CERT: resolveCertPath(env.GRPC_CLIENT_CERT, 'client.pem'),
  };

  const missing = Object.entries(files)
    .filter(([, file]) => !fs.existsSync(file))
    .map(([name, file]) => `${name}=${file}`);
  if (missing.length > 0) {
    throw new Error(
      `mTLS certificate files not found: ${missing.join(', ')}. ` +
        'Run scripts/gen-dev-certs.sh or set GRPC_INSECURE=1 to allow plaintext.'
    );
  }

  return grpc.credentials.createSsl(
    fs.readFileSync(files.GRPC_CA_CERT),
    fs.readFileSync(files.GRPC_CLIENT_KEY),
    fs.readFileSync(files.GRPC_CLIENT_CERT)
  );
}
