import { dirname } from 'node:path';
import {
  DEFAULT_COMPUTE_ML_HOST,
  DEFAULT_COMPUTE_ML_PORT,
  MODEL_KEY_MULTILEG,
  MODEL_KEY_PEER_DINNER,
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
  const artifactPath = process.env.EIGOS_ML_ARTIFACT_PATH?.trim() || undefined;
  const expectedArtifactDigest = process.env.EIGOS_ML_ARTIFACT_DIGEST?.trim() || undefined;
  const peerDinnerArtifactPath = process.env.EIGOS_PEER_DINNER_ARTIFACT_PATH?.trim() || undefined;
  const expectedPeerDinnerArtifactDigest =
    process.env.EIGOS_PEER_DINNER_ARTIFACT_DIGEST?.trim() || undefined;

  if (!artifactPath && !peerDinnerArtifactPath) {
    throw new Error('At least one of EIGOS_ML_ARTIFACT_PATH or EIGOS_PEER_DINNER_ARTIFACT_PATH is required');
  }
  const artifactDir =
    process.env.EIGOS_ML_ARTIFACT_DIR?.trim() || dirname((artifactPath ?? peerDinnerArtifactPath)!);
  const authToken = process.env.EIGOS_ML_COMPUTE_TOKEN?.trim() || undefined;
  const allowUnauthenticatedDev = process.env.EIGOS_ML_ALLOW_DEV_NO_AUTH === 'true';

  const handle = await startComputeMlServer({
    host,
    port,
    artifactDir,
    artifactPath,
    expectedArtifactDigest,
    peerDinnerArtifactPath,
    expectedPeerDinnerArtifactDigest,
    authToken,
    allowUnauthenticatedDev,
  });

  const multileg = artifactPath ? handle.getActiveModel() : null;
  const peerDinner = handle.getActivePeerDinnerModel();
  const primary = multileg ?? peerDinner!;

  // Emit single-line readiness JSON (never log secrets)
  console.log(
    JSON.stringify({
      event: 'compute_ml_ready',
      host: handle.host,
      port: handle.port,
      baseUrl: handle.baseUrl,
      modelName: primary.artifact.modelName,
      modelVersion: primary.artifact.modelVersion,
      artifactDigest: primary.artifact.artifactDigest,
      featureSpecDigest: primary.artifact.featureSpecDigest,
      loadedAt: primary.loadedAt,
      models: {
        [MODEL_KEY_MULTILEG]: multileg
          ? {
              modelName: multileg.artifact.modelName,
              modelVersion: multileg.artifact.modelVersion,
              artifactDigest: multileg.artifact.artifactDigest,
              featureSpecDigest: multileg.artifact.featureSpecDigest,
              loadedAt: multileg.loadedAt,
            }
          : null,
        [MODEL_KEY_PEER_DINNER]: peerDinner
          ? {
              modelName: peerDinner.artifact.modelName,
              modelVersion: peerDinner.artifact.modelVersion,
              artifactDigest: peerDinner.artifact.artifactDigest,
              featureSpecDigest: peerDinner.artifact.featureSpecDigest,
              loadedAt: peerDinner.loadedAt,
            }
          : null,
      },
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
