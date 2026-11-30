// Loaded only in an isolated Harness profile by gateway-page-browser-e2e.js.
import {appendFileSync, existsSync, readFileSync, unlinkSync} from 'node:fs';
import {join} from 'node:path';

export function apply(ctx) {
  const file = process.env.REPLICA_TEST_RELEASE_FEED;
  if (!file || file !== join(process.env.REPLICA_DATA, 'release-feed.json')) throw new Error('Expected isolated release fixture');
  ctx.effect(() => {
    const original = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      const version=process.env.REPLICA_TEST_SIGNED_VERSION;
      if (version && /^\d+\.\d+\.\d+$/.test(version)) {
        const rejectProbe=join(process.env.REPLICA_DATA,'reject-next-health-probe');
        if (/^http:\/\/127\.0\.0\.1:\d+\/api\/m\/v1\/info$/.test(String(input)) && existsSync(rejectProbe)) {
          unlinkSync(rejectProbe);
          return Promise.resolve(Response.json({hostId:'different-fixture-host'}));
        }
        const url='https://github.com/Suntset9/dsh-mobile-replica/releases/download/v'+version+'/';
        for (const asset of ['release-signature.json','dsh-mobile-replica-'+version+'.tgz']) {
          if (String(input)===url+asset) return Promise.resolve(new Response(readFileSync(join(process.env.REPLICA_DATA,'release',asset))));
        }
      }
      if (String(input) !== 'https://api.github.com/repos/Suntset9/dsh-mobile-replica/releases/latest') return original(input, options);
      appendFileSync(file+'.checks', 'check\n');
      const tag = JSON.parse(readFileSync(file, 'utf8'));
      return Promise.resolve(tag ? Response.json({tag_name:tag}) : new Response(null, {status:503}));
    };
    return () => { globalThis.fetch = original; };
  });
}
