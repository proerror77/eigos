import { isAbsolute } from 'node:path';
import { readPrivateSourceFile } from '../../core/private-source.js';
import { sparedQuotePilot } from './pilot.js';

const file = process.env.EIGOS_SPARED_QUOTE_CONFIG_FILE;
if (!file || !isAbsolute(file)) throw new Error('The spared quote pilot requires an absolute synthetic fixture config path');

export const { functions, sources } = sparedQuotePilot(JSON.parse(await readPrivateSourceFile(file)));
