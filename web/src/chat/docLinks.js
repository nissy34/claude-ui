// Links inside a document shown in the viewer (ArtifactView), resolved against the document itself.

// Files are served from signed URLs, /raw/<session>/<sig>/<absolute path> or /lib/<project>/<sig>/<path>,
// signed per session or project, so a file next to this one is reached by keeping the prefix.
const SIGNED_RE = /^(\/(?:raw|lib)\/[^/]+\/[^/]+)(\/.*)$/;

/**
 * A relative link (or image) in a document, resolved from the document's own folder rather than the
 * app's address: { url (signed, no hash), path, hash } or null for #anchors, other schemes and
 * protocol-relative links. A link starting with / is taken from the root of the file's tree.
 */
export function resolveDocLink(href, fileUrl) {
  if (!href || !fileUrl || href.startsWith('#') || href.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return null;
  const m = SIGNED_RE.exec(new URL(fileUrl, 'http://x').pathname);
  if (!m) return null;
  const [, prefix, filePath] = m;
  let u;
  try {
    u = new URL(href, `http://x${filePath}`);
  } catch {
    return null;
  }
  let path, hash;
  try {
    path = decodeURIComponent(u.pathname);
    hash = decodeURIComponent(u.hash.slice(1));
  } catch {
    return null;
  }
  if (prefix.startsWith('/lib/')) path = path.slice(1);
  else if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  return { url: prefix + u.pathname, path, hash };
}
