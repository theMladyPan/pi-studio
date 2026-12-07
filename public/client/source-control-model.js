/** Project one status section into visible rows. Folder rows never become Git targets. */
export function sourceRows(files, view, collapsed) {
  if (view === "flat") return files.map((file) => ({ file, depth: 0 }));
  const node = () => ({ dirs: new Map(), files: [] });
  const root = node();
  for (const file of files) {
    const parts = file.path.split("/");
    let folder = root;
    for (const name of parts.slice(0, -1)) {
      if (!folder.dirs.has(name)) folder.dirs.set(name, node());
      folder = folder.dirs.get(name);
    }
    folder.files.push(file);
  }
  const rows = [];
  const walk = (folder, parent, depth) => {
    for (const [name, next] of [...folder.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      const path = parent ? `${parent}/${name}` : name;
      const open = !collapsed.has(path);
      rows.push({ folder: { name, path, open }, depth });
      if (open) walk(next, path, depth + 1);
    }
    for (const file of [...folder.files].sort((a, b) => a.path.localeCompare(b.path))) rows.push({ file, depth });
  };
  walk(root, "", 0);
  return rows;
}

/** Selection is per section. The discard action is deliberately path-wide. */
export function sourcePicks(selections) {
  const staged = [...selections.staged.paths];
  const changes = [...selections.changes.paths];
  return { staged, changes, paths: [...new Set([...staged, ...changes])], count: staged.length + changes.length };
}
