// Mounted exclusively by phone-host-fixture's temporary profile. Exercise the native
// Cordis waterfall even on development machines where a desktop addon auto-grants tools.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export const name = 'fixture-mobile-approval';
export function apply(ctx) {
  ctx.on(
    'session/event',
    (session, event) => {
      if (event.type !== 'user/message' || event.data.source?.kind !== 'user') return;
      const input = event.data.content.find((p) => p.type === 'text')?.text;
      if (input !== 'fixture-phone-approval') return;
      const agent = ctx.get('agents').get(session.id);
      const request = {
        agent,
        toolName: 'fixture_read',
        reason: '读取隔离测试文件',
        callId: 'isolated-' + session.id,
      };
      void ctx
        .waterfall('approval/request', request, () => Promise.resolve('unavailable'))
        .then((outcome) => writeFile(join(process.env.REPLICA_DATA, 'fixture-verdict'), String(outcome)));
    },
    { global: true }
  );
}
