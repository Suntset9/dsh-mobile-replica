import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Codex Desktop moved its sidebar preferences from JSON to SQLite. Only
// project membership is relevant here. Thread visibility and available
// projects always come from the current account's App Server.
const settings = ['thread-project-assignments', 'projectless-thread-ids', 'local-projects'];

export async function desktopMembership(home) {
  let values = {};
  if (home) {
    let db;
    try {
      const {DatabaseSync} = await import('node:sqlite');
      db = new DatabaseSync(join(home, '.codex-global-state.sqlite'), {readOnly:true});
      const rows = db.prepare("SELECT key, value FROM settings WHERE scope = 'global' AND key IN (?, ?, ?)").all(...settings);
      for (const {key, value} of rows) values[key] = JSON.parse(value);
    } catch {
      // Older Desktop versions only persist the JSON file.
      if (!db) {
        try { values = JSON.parse(await readFile(join(home, '.codex-global-state.json'), 'utf8')) || {}; }
        catch { /* No desktop project preferences in this profile. */ }
      }
    } finally {
      db?.close();
    }
  }
  const assignments = values['thread-project-assignments'] || {};
  const projectless = new Set(Array.isArray(values['projectless-thread-ids']) ? values['projectless-thread-ids'] : []);
  const legacy = values['local-projects'] || {};
  // A null decision means Desktop excluded the thread from local projects.
  // No decision leaves App Server membership and workspace matching available.
  return (threadId, projects) => {
    const assignment = assignments[threadId];
    if (!assignment) return projectless.has(threadId) ? null : undefined;
    if (assignment.projectKind !== 'local' || typeof assignment.projectId !== 'string') return null;
    const id = assignment.projectId;
    const direct = projects.find(project => project.id === id);
    if (direct) return direct;
    const migrated = projects.filter(project => project.desktopId === id);
    if (migrated.length === 1) return migrated[0];

    // Some migrated catalogs predate the desktop ID in project metadata.
    const saved = legacy[id];
    if (Array.isArray(saved?.rootPaths)) {
      const matches = projects.filter(p => p.name === saved.name && p.roots.length === saved.rootPaths.length &&
        p.roots.every(root => saved.rootPaths.includes(root.path)));
      if (matches.length === 1) return matches[0];
    }
    return null;
  };
}
