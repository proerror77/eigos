import { dirname } from 'node:path';
import {
  DEFAULT_COMPUTE_ML_HOST,
  DEFAULT_COMPUTE_ML_PORT,
  startComputeMlServer,
} from './server.js';

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_COMPUTE_ML_PORT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid EIGOS_ML_COMPUTE_PORT: ${raw}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const host = process.env.EIGOS_ML_COMPUTE_HOST?.trim() || DEFAULT_COMPUTE_ML_HOST;
  const port = parsePort(process.env.EIGOS_ML_COMPUTE_PORT);
  const artifactPath = process.env.EIGOS_ML_ARTIFACT_PATH?.trim();
  if (!artifactPath) {
    throw new Error('EIGOS_ML_ARTIFACT_PATH is required');
  }
  const artifactDir = process.env.EIGOS_ML_ARTIFACT_DIR?.trim() || dirname(artifactPath);
  const expectedArtifactDigest = process.env.EIGOS_ML_ARTIFACT_DIGEST?.trim() || undefined;
  const authToken = process.env.EIGOS_ML_COMPUTE_TOKEN?.trim() || undefined;
  const allowUnauthenticatedDev = process.env.EIGOS_ML_ALLOW_DEV_NO_AUTH === 'true';

  const handle = await startComputeMlServer({
    host,
    port,
    artifactDir,
    artifactPath,
    expectedArtifactDigest,
    authToken,
    allowUnauthenticatedDev,
  });

  const active = handle.getActiveModel();
  // Emit single-line readiness JSON (never log secrets)
  console.log(
    JSON.stringify({
      event: 'compute_ml_ready',
      host: handle.host,
      port: handle.port,
      baseUrl: handle.baseUrl,
      modelName: active.artifact.modelName,
      modelVersion: active.artifact.modelVersion,
      artifactDigest: active.artifact.artifactDigest,
      featureSpecDigest: active.artifact.featureSpecDigest,
      loadedAt: active.loadedAt,
    }),
  );

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    void handle
      .close()
      .then(() => {
        console.log(JSON.stringify({ event: 'compute_ml_stopped', signal }));
        process.exit(0);
      })
      .catch((err) => {
        console.error(JSON.stringify({ event: 'compute_ml_stop_error', error: String(err) }));
        process.exit(1);
      });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      event: 'compute_ml_startup_failed',
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
