// Loaded only in an isolated Harness profile by gateway-page-browser-e2e.js.
import {appendFileSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

export function apply(ctx) {
  const file = process.env.REPLICA_TEST_RELEASE_FEED;
  if (!file || file !== join(process.env.REPLICA_DATA, 'release-feed.json')) throw new Error('Expected isolated release fixture');
  ctx.effect(() => {
    const original = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      if (String(input) !== 'https://api.github.com/repos/Suntset9/dsh-mobile-replica/releases/latest') return original(input, options);
      appendFileSync(file+'.checks', 'check\n');
      const tag = JSON.parse(readFileSync(file, 'utf8'));
      return Promise.resolve(tag ? Response.json({tag_name:tag}) : new Response(null, {status:503}));
    };
    return () => { globalThis.fetch = original; };
  });
}
