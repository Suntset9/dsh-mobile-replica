import { extraAccess } from './extra-tools.js';
import { codexAccess } from './codex/mobile-actions.js';
import { HttpError } from './store.js';
import { adminChatDevice, chatActions } from '../public/admin-chat-policy.js';

export const tiers = ['readonly', 'approve', 'standard', 'full'];
const reads = new Set(
  (
    'sidebar/folds sessions session/messages session/modes events events/stream models workspace/list push/key approval/list question/list session/delivery session/search ext/list ext/meta ext/invoke session/attachment session/file attachment/get file/read file/stat file/list device/access session/read push/status push/test push/subscribe push/unsubscribe ' +
    'plugins/list session/turns session/turn-context session/insights session/step session/changes session/artifacts session/stats session/sources session/monitor skill/list skill/read skill/project skill/document preset/list preset/read channels/list command/list task/list task/history subagent/list goal/get market/list market/search market/status market/progress git/status git/repositories git/history git/commit-detail git/pr-discussions git/pr-comments git/diff git/prs git/pr-diff git/pr-checks'
  ).split(' ')
);
const decisions = new Set(['approval/respond', 'question/respond']);
const admin =
  /^(?:workspace\/(?!list$)|git\/|file\/(?:create|rename)|task\/(?!list$|history$)|subagent\/(?!list$)|goal\/(?!get$)|market\/(?!list$|search$|status$)|channels\/(?!list$)|permission\/(?:select|default)|preset\/(?:select|default|copy|remove)|skill\/(?:save|remove))/;
export function requireAccess(tier, action) {
  if (tier === adminChatDevice) {
    if (chatActions.has(action)) return;
    throw new HttpError(403, '后台聊天仅允许查看和收发会话');
  }
  if (Object.hasOwn(codexAccess,action) || Object.hasOwn(extraAccess,action)) {
    if(tiers.includes(tier) && tiers.indexOf(tier)>=tiers.indexOf(codexAccess[action] ?? extraAccess[action]))return;
    throw new HttpError(403,'这台手机没有此操作权限，可在 Mac 的手机网关设备列表调整');
  }
  if (
    reads.has(action) ||
    tier === 'full' ||
    (tier === 'approve' && decisions.has(action)) ||
    (tier === 'standard' && !admin.test(action))
  )
    return;
  throw new HttpError(403, '这台手机没有此操作权限，可在 Mac 的手机网关设备列表调整');
}
