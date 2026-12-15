// Standalone maintenance check. Inspect only connection metadata, never follow credential references.
import { constants, openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const now = Date.now();
const warningWindow = 7 * 24 * 60 * 60 * 1000;
const serviceFile = 'EIGOS_SERVICE_CONNECTION_FILE';
const providers = ['Fliggy', 'RollingGo'];
const actions = {
  missing: 'configure_connection',
  invalid: 'check_private_config_and_expiry',
  inactive: 'confirm_intentional_deactivation',
  expired: 'renew_authorization_then_verify',
  expiring: 'schedule_renewal',
  no_expiry: 'review_undated_connection',
};
let exitCode = 0;

function report(config, provider, status, index, expiresAt) {
  const severity = status === 'ok' ? 0 : ['expiring', 'no_expiry'].includes(status) ? 1 : 2;
  exitCode = Math.max(exitCode, severity);
  const event = { event: 'connection_expiry', config, provider, index, status, expiresAt, action: actions[status] };
  const priority = process.env.JOURNAL_STREAM ? ['<6>', '<4>', '<3>'][severity] : '';
  console.log(priority + JSON.stringify(event));
}

function check(config, provider, row, index) {
  if (row?.active === false) return report(config, provider, 'inactive', index);
  if (row?.active !== true) return report(config, provider, 'invalid', index);
  const value = row.expiresAt;
  if (value == null && provider === 'DiDi') return report(config, provider, 'no_expiry', index);
  // UTC only, including minute precision. Date.parse alone accepts normalized dates such as February 30.
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?Z$/.test(value))
    return report(config, provider, 'invalid', index);
  const end = Date.parse(value);
  if (!Number.isFinite(end) || new Date(end).toISOString().slice(0, 10) !== value.slice(0, 10))
    return report(config, provider, 'invalid', index);
  const status = end <= now ? 'expired' : end - now <= warningWindow ? 'expiring' : 'ok';
  report(config, provider, status, index, new Date(end).toISOString());
}

function load(path) {
  if (!isAbsolute(path)) throw new Error();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077) || info.size > 65536)
      throw new Error();
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

function inspect(config, provider) {
  const path = process.env[config];
  if (!path) return report(config, provider, 'missing');
  let data;
  try {
    data = load(path);
  } catch (error) {
    return report(config, provider, error.code === 'ENOENT' ? 'missing' : 'invalid');
  }
  const rows = Array.isArray(data) ? data : [data];
  if (config !== serviceFile) {
    if (!rows.length) report(config, provider, 'missing');
    rows.forEach((row, index) => check(config, provider, row, index));
    return;
  }
  const missing = new Set(providers);
  rows.forEach((row, index) => {
    if (typeof row?.provider !== 'string') return report(config, provider, 'invalid', index);
    if (!providers.includes(row.provider)) return;
    missing.delete(row.provider);
    check(config, row.provider, row, index);
  });
  for (const name of missing) report(config, name, 'missing');
}

inspect(serviceFile, 'Services');
inspect('EIGOS_DIDI_CONNECTION_FILE', 'DiDi');
inspect('EIGOS_AMAP_CONNECTION_FILE', 'Amap');
inspect('EIGOS_BETA_AMAP_CONNECTION_FILE', 'BetaAmap');
const trial = 'EIGOS_BETA_FLYAI_TRIAL_UNTIL';
if (process.env[trial]) check(trial, 'BetaFlyAI', { active: true, expiresAt: process.env[trial] });
else report(trial, 'BetaFlyAI', 'missing');
process.exitCode = exitCode;
