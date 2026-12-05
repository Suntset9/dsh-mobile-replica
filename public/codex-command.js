// App Server command strings can include the desktop's shell launcher. Only
// unwrap known shell command switches for display. The inspected command stays verbatim.
export function commandPreview(command) {
  if (typeof command !== 'string') return '';
  const input = command.trim();
  const executable = /^(?:"([^"]+)"|'([^']+)'|([^\s]+))\s+([\s\S]+)$/.exec(input);
  if (!executable) return input;
  const path = executable[1] || executable[2] || executable[3];
  const name = path.split(/[\\/]/).at(-1).toLowerCase().replace(/\.exe$/, '');
  const powershell = name === 'pwsh' || name === 'powershell';
  let args;
  if (powershell) args = /^(?:(?:-NoLogo|-NoProfile|-NonInteractive|-NoProfileLoadTime|-ExecutionPolicy\s+\w+)\s+)*-(?:Command|c)\s+([\s\S]+)$/i;
  else if (name === 'cmd') args = /^(?:\/[dqs]\s+)*\/c\s+([\s\S]+)$/i;
  else if (['sh','bash','zsh','dash','ksh','fish'].includes(name)) args = /^(?:-l\s+)?-(?:lc|cl|c)\s+([\s\S]+)$/;
  const script = args?.exec(executable[4])?.[1];
  if (!script) return input;
  if (script[0] === '"' && script.endsWith('"')) {
    // On Windows Codex can serialize both the executable and its argument as
    // quoted JSON strings. Plain shell quoting must retain literal backslashes.
    if (powershell && (path.includes('\\\\') || script.includes('\\"'))) {
      try { return JSON.parse(script); } catch { /* native shell quoting */ }
    }
    return script.slice(1, -1);
  }
  if (script[0] === "'" && script.endsWith("'")) return script.slice(1, -1).replace(/'\\''|'"'"'/g, "'");
  return script;
}
