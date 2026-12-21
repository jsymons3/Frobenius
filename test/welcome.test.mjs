import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext, Script } from 'node:vm';
import { generateWallet } from '../src/crypto.mjs';

const html = readFileSync(new URL('../src/ui/app.html', import.meta.url), 'utf8');
const script = html.split('<script nonce="__NONCE__">')[1].split('</script>')[0];
const link = script.slice(script.indexOf('function welcomeBeans()'), script.indexOf('function receiveTab()'));
const chainId = 'frobenius-beans-1f8b0c85557068452a2ae22487b39d2ebac521f419d5750cdc9a3a958c9fe4bf0ffd49a8903a0e22c0806ef57bceba17';

it('offers the F³ grant only on the pinned Beans network, sharing the receive address alone', () => {
  new Script(script);
  const wallet = generateWallet();
  const render = network => runInNewContext(link + '\nwelcomeBeans()', {
    state: { network, wallet }, el: (tag, props, ...children) => ({ tag, ...props, children }),
  });
  assert.equal(render(null), null);
  assert.equal(render({ chainId: chainId + 'x' }), null);
  const offer = render({ chainId });
  const anchor = offer.children[0];
  assert.equal(anchor.href, 'https://f-3.ai/frobenius/receive#' + wallet.address);
  assert.equal(anchor.rel, 'noopener noreferrer');
  assert.ok(!JSON.stringify(offer).includes(wallet.seed));
});
