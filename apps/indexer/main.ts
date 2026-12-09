import { selectedInstallation } from '../installation.js';
import { verifyEigosStartupIsolation } from '../../packages/solutions/eigos/installation.js';
import { startIndexer } from './start.js';

const installation = await selectedInstallation();
await verifyEigosStartupIsolation(installation);
await startIndexer(installation);
