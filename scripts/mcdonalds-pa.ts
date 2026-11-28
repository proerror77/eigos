import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import { OntologyClient } from '../packages/sdk/client.js';
import { McDonaldsMcp } from '../packages/sdk/mcdonalds-mcp.js';
import { McDonaldsPA, type McDonaldsPAMode } from '../packages/sdk/mcdonalds-pa.js';
import { mcdonaldsProofHash } from '../packages/ontology/mcdonalds.js';

const taskId = z.uuid().parse(process.argv[2]);
const flags = process.argv.slice(3);
const submit = flags.includes('--confirm-order');
const claim = flags.includes('--confirm-coupons');
if (flags.some(argument => argument !== '--confirm-order' && argument !== '--confirm-coupons') || (submit && claim))
  throw new Error('Unexpected arguments; pass at most one of --confirm-order or --confirm-coupons');
if ((submit || claim) && (!process.stdin.isTTY || !process.stderr.isTTY))
  throw new Error('Account mutation confirmation requires the PA user’s terminal');

const config = z.object({
  EIGOS_PA_URL: z.url(),
  EIGOS_PA_TOKEN: z.string().min(16),
  EIGOS_MCDONALDS_PA_CONNECTION: mcdonaldsProofHash,
  EIGOS_MCDONALDS_PA_DIRECTORY: z.string().min(1),
  MCD_MCP_TOKEN: z.string().min(16),
}).parse(process.env);

const url = new URL(config.EIGOS_PA_URL);
if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))
  throw new Error('Use HTTPS for the PA’s remote EIGOS connection');

const mode: McDonaldsPAMode = submit ? 'submit' : claim ? 'claim' : 'read';
const pa = new McDonaldsPA({
  ontology: new OntologyClient({ baseUrl: url.href, token: config.EIGOS_PA_TOKEN }),
  provider: new McDonaldsMcp(config.MCD_MCP_TOKEN),
  localConnectionId: config.EIGOS_MCDONALDS_PA_CONNECTION,
  privateDirectory: config.EIGOS_MCDONALDS_PA_DIRECTORY,
  confirm: submit ? async ({ quote, expiresAt }, signal) => {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    const lines = quote.items.map(item => `${item.quantity} × ${item.name}（${item.productCode}）`);
    const payable = (quote.totalMinor / 100).toFixed(2);
    const deliveryFee = (quote.deliveryFeeMinor / 100).toFixed(2);
    const packingFee = (quote.packingFeeMinor / 100).toFixed(2);
    try {
      const answer = await terminal.question([
        '麦当劳麦乐送下单确认',
        `${quote.store.name}${quote.deliveryAddress ? ` · 配送至 ${quote.deliveryAddress}` : ` · 地址 ID ${quote.addressId}`}`,
        ...(quote.reservationDate ? [`预约送达：${quote.reservationDate}`] : []),
        ...lines,
        `配送费 ¥${deliveryFee}${quote.packingFeeMinor ? ` · 打包费 ¥${packingFee}` : ''} · 应付 ¥${payable} · 有效至 ${new Date(expiresAt).toLocaleTimeString('zh-CN')}`,
        '确认创建此订单，请输入「确认下单」\n',
      ].join('\n'), { signal });
      return answer.trim() === '确认下单';
    } finally { terminal.close(); }
  } : undefined,
  confirmClaim: claim ? async ({ reason }, signal) => {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await terminal.question([
        '麦当劳一键领券确认',
        ...(reason ? [`原因：${reason}`] : []),
        '确认自动领取当前可领优惠券到本人麦当劳账号，请输入「确认领券」\n',
      ].join('\n'), { signal });
      return answer.trim() === '确认领券';
    } finally { terminal.close(); }
  } : undefined,
});

const result = await pa.answer(taskId, AbortSignal.timeout(120000), mode);
console.log(JSON.stringify(result));
