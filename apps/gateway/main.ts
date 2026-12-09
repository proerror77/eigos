import { selectedInstallation } from '../installation.js';
import { verifyEigosStartupIsolation } from '../../packages/solutions/eigos/installation.js';
import { startGateway } from './start.js';

const installation = await selectedInstallation();
await verifyEigosStartupIsolation(installation);
const adapter = process.env.EIGOS_SOLUTION_MANIFEST === undefined ? (await import('./app.js')).eigosApp : undefined;
await startGateway(installation, adapter);
