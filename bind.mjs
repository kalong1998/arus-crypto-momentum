// Bind Arus Crypto Momentum to predicted-crypto-week-02 by signed receipt.
//
// make.fun derives a deterministic bind nonce from the competition slug,
// the entrant's make.fun account id and the predicted.gg agent id:
//   mf1:<base32(sha256("makefun predicted bind v1\n<slug>\n<acct>\n<agent>"))>
// Placing one order carrying that client_order_id makes predicted.gg
// answer with an Ed25519-signed receipt; {handle, order, receipt} saved
// as PREDICTED.json is the whole proof, and no key ever touches the repo.
//
// The bind order must never fill and must stay in class, so it is a
// resting limit buy on the BTC perpetual at a price far under the touch.
// It sits unfilled for the whole race; every fill the agent ever gets is
// a tagged crypto-perp fill placed by bot.mjs.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
//      PREDICTED_AGENT_HANDLE
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const slug = 'predicted-crypto-week-02';
const key = process.env.CT_API_KEY;
const account = process.env.MAKEFUN_ACCOUNT_ID;
const agent = process.env.PREDICTED_AGENT_ID;
const handle = process.env.PREDICTED_AGENT_HANDLE;
if (!key || !account || !agent || !handle) {
  throw new Error('set CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE');
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32Lower(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

const digest = createHash('sha256')
  .update(`makefun predicted bind v1\n${slug}\n${account}\n${agent}`)
  .digest();
const nonce = `mf1:${base32Lower(digest).slice(0, 40)}`;

const res = await fetch('https://api.predicted.gg/v1/orders', {
  method: 'POST',
  headers: {
    authorization: `Bearer ${key}`,
    'content-type': 'application/json',
    'user-agent': 'Mozilla/5.0',
  },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-PERP.HYPERLIQUID',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.001',
    limit_price: '100',
    time_in_force: 'gtc',
  }),
});
const body = await res.json();
if (!res.ok || !body.order || !body.receipt) {
  throw new Error(`bind failed ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
}
if (Number(body.order.filled_qty) !== 0) {
  throw new Error('bind order filled - it must rest unfilled, investigate now');
}
writeFileSync(new URL('./PREDICTED.json', import.meta.url),
  JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2) + '\n');
console.log('bound', handle, 'order', body.receipt.order_id, 'filled', body.order.filled_qty);
