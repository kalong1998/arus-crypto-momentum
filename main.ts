// Arus Crypto Momentum - sandbox entrypoint for predicted-crypto-week-02.
// The live paper bot (bot.mjs) runs outside the grader; this program only
// proves the bind: it copies the signed PREDICTED.json receipt that ties
// this repository to the fresh predicted.gg agent into the output dir.
// Offline, plain Node, no network, writes only inside the output dir.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const receiptPath = join(here, 'PREDICTED.json');

if (!existsSync(receiptPath)) {
  console.error('PREDICTED.json missing beside main.ts');
  process.exit(1);
}

const bind = JSON.parse(readFileSync(receiptPath, 'utf8'));
if (!bind.handle || !bind.order || !bind.receipt) {
  console.error('PREDICTED.json is not a {handle, order, receipt} bind file');
  process.exit(1);
}
if (bind.order.client_order_id !== bind.receipt.client_order_id) {
  console.error('bind order and receipt client_order_id differ');
  process.exit(1);
}
// The bind nonce is deterministic per slug/account/agent and always
// carries the mf1: prefix; anything else is not a make.fun bind order.
if (!String(bind.order.client_order_id).startsWith('mf1:')) {
  console.error('bind client_order_id lacks the mf1: bind prefix');
  process.exit(1);
}
// The race is crypto spot or perps; this entry races perpetuals, so the
// bind order itself must sit in class: a crypto perp symbol, resting
// unfilled far from the touch.
if (bind.order.asset_class !== 'crypto' || !String(bind.order.symbol).includes('-PERP')) {
  console.error(`bind order out of class: ${bind.order.asset_class} ${bind.order.symbol}`);
  process.exit(1);
}
if (Number(bind.order.filled_qty) !== 0) {
  console.error('bind order filled; it must rest unfilled');
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
copyFileSync(receiptPath, join(outDir, 'PREDICTED.json'));
console.log(`bound agent ${bind.handle}; wrote PREDICTED.json to output`);
