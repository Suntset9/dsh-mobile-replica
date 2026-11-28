import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const project = fileURLToPath(new URL('../', import.meta.url));
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const string = value => '<string>' + escape(value) + '</string>';
const key = value => '<key>' + escape(value) + '</key>';
const item = (name, value) => key(name) + string(value);

export function launchAgent(label, args, env, root, { logErrors = true } = {}) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n' + [
    item('Label', label), key('ProgramArguments') + '<array>' + args.map(string).join('') + '</array>',
    item('WorkingDirectory', project), key('EnvironmentVariables') + '<dict>' + Object.entries(env).map(([k, v]) => item(k, v)).join('') + '</dict>',
    key('RunAtLoad') + '<true/>', key('KeepAlive') + '<true/>', key('ThrottleInterval') + '<integer>5</integer>',
    ...(logErrors ? [item('StandardErrorPath', join(root, label + '.err.log'))] : []),
  ].join('\n') + '\n</dict></plist>\n';
}
