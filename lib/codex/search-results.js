export function searchDetails(item) {
  const links = [],
    seen = new Set();
  function link(value) {
    const raw = typeof value === 'string' ? value : value?.url;
    if (typeof raw !== 'string' || raw.length > 4096 || links.length >= 40) return;
    let url;
    try {
      url = new URL(raw);
    } catch {
      return;
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      seen.has(url.href)
    )
      return;
    seen.add(url.href);
    links.push({
      url: url.href,
      title: String(value?.title || url.hostname).slice(0, 200),
      snippet: String(value?.snippet || '').slice(0, 600),
    });
  }
  for (const group of (Array.isArray(item.results) ? item.results : []).slice(0, 80)) {
    link(group);
    for (const entry of (Array.isArray(group?.results) ? group.results : []).slice(0, 50)) link(entry);
  }
  link(item.action?.url);
  return {
    query: String(
      item.query ||
        item.action?.query ||
        item.action?.queries?.join(' · ') ||
        item.action?.pattern ||
        '',
    ).slice(0, 1000),
    links,
  };
}
