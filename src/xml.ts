// A deliberately small, namespace-aware XML parser. It handles the subset of
// XML that CalDAV clients actually send: elements, attributes, xmlns scoping,
// text, CDATA, comments, processing instructions and a DOCTYPE line. It does
// not handle entity definitions, and it never executes anything.

export interface XmlNode {
  /** Local name (without prefix). */
  name: string;
  /** Resolved namespace URI ('' if none). */
  ns: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  /** Concatenated, entity-decoded text content directly inside this element. */
  text: string;
}

export const NS = {
  DAV: 'DAV:',
  CALDAV: 'urn:ietf:params:xml:ns:caldav',
  CS: 'http://calendarserver.org/ns/',
  APPLE: 'http://apple.com/ns/ical/',
} as const;

export function escapeXml(s: string): string {
  return s.replace(/[<>&"']/g, (c) => {
    switch (c) {
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '&':
        return '&amp;';
      case '"':
        return '&quot;';
      default:
        return '&apos;';
    }
  });
}

function decodeEntities(s: string): string {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, ent: string) => {
    if (ent[0] === '#') {
      const code =
        ent[1] === 'x' || ent[1] === 'X'
          ? parseInt(ent.slice(2), 16)
          : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(code)) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    switch (ent) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default:
        return m;
    }
  });
}

/** Find the index of the '>' that closes the tag starting at `start` ('<'). */
function findTagEnd(s: string, start: number): number {
  let quote = '';
  for (let j = start + 1; j < s.length; j++) {
    const c = s[j];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return j;
    }
  }
  return -1;
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\r' || c === '\n';
}

function parseTag(tag: string): { name: string | null; attrs: Record<string, string> } {
  const attrs: Record<string, string> = {};
  let j = 0;
  while (j < tag.length && !isSpace(tag[j])) j++;
  const name = tag.slice(0, j);
  if (!name) return { name: null, attrs };
  while (j < tag.length) {
    while (j < tag.length && isSpace(tag[j])) j++;
    if (j >= tag.length) break;
    let k = j;
    while (k < tag.length && tag[k] !== '=' && !isSpace(tag[k])) k++;
    const attrName = tag.slice(j, k);
    while (k < tag.length && isSpace(tag[k])) k++;
    if (tag[k] === '=') {
      k++;
      while (k < tag.length && isSpace(tag[k])) k++;
      const q = tag[k];
      if (q === '"' || q === "'") {
        k++;
        const endQ = tag.indexOf(q, k);
        if (endQ === -1) return { name: null, attrs };
        if (attrName) attrs[attrName] = decodeEntities(tag.slice(k, endQ));
        k = endQ + 1;
      } else {
        let e = k;
        while (e < tag.length && !isSpace(tag[e])) e++;
        if (attrName) attrs[attrName] = decodeEntities(tag.slice(k, e));
        k = e;
      }
    } else if (attrName) {
      attrs[attrName] = '';
    }
    j = k;
  }
  return { name, attrs };
}

/**
 * Parse an XML document and return its root element, or null if the input is
 * not well-formed enough to use.
 */
export function parseXml(input: string): XmlNode | null {
  const s = input.replace(/^\uFEFF/, '');
  const len = s.length;
  let i = 0;

  interface Frame {
    node: XmlNode;
    nsMap: Record<string, string>;
  }
  const baseNs: Record<string, string> = {
    '': '',
    xml: 'http://www.w3.org/XML/1998/namespace',
  };
  const roots: XmlNode[] = [];
  const stack: Frame[] = [];

  const appendText = (t: string): void => {
    if (stack.length) stack[stack.length - 1].node.text += t;
  };
  const appendChild = (n: XmlNode): void => {
    if (stack.length) stack[stack.length - 1].node.children.push(n);
    else roots.push(n);
  };

  while (i < len) {
    if (s[i] === '<') {
      if (s.startsWith('<!--', i)) {
        const end = s.indexOf('-->', i + 4);
        if (end === -1) return null;
        i = end + 3;
        continue;
      }
      if (s.startsWith('<![CDATA[', i)) {
        const end = s.indexOf(']]>', i + 9);
        if (end === -1) return null;
        appendText(s.slice(i + 9, end));
        i = end + 3;
        continue;
      }
      if (s.startsWith('<?', i)) {
        const end = s.indexOf('?>', i + 2);
        if (end === -1) return null;
        i = end + 2;
        continue;
      }
      if (s.startsWith('<!', i)) {
        // DOCTYPE etc. - skip to closing '>'
        const end = s.indexOf('>', i);
        if (end === -1) return null;
        i = end + 1;
        continue;
      }
      if (s[i + 1] === '/') {
        const end = s.indexOf('>', i);
        if (end === -1) return null;
        if (!stack.length) return null;
        stack.pop();
        i = end + 1;
        continue;
      }
      // Opening tag
      const end = findTagEnd(s, i);
      if (end === -1) return null;
      let tag = s.slice(i + 1, end);
      let selfClose = false;
      if (tag.endsWith('/')) {
        selfClose = true;
        tag = tag.slice(0, -1);
      }
      const { name: rawName, attrs } = parseTag(tag.trim());
      if (!rawName) return null;

      const parentMap = stack.length ? stack[stack.length - 1].nsMap : baseNs;
      let nsMap = parentMap;
      let copied = false;
      for (const key of Object.keys(attrs)) {
        if (key === 'xmlns') {
          if (!copied) {
            nsMap = { ...parentMap };
            copied = true;
          }
          nsMap[''] = attrs[key];
        } else if (key.startsWith('xmlns:')) {
          if (!copied) {
            nsMap = { ...parentMap };
            copied = true;
          }
          nsMap[key.slice(6)] = attrs[key];
        }
      }

      const ci = rawName.indexOf(':');
      const prefix = ci > 0 ? rawName.slice(0, ci) : '';
      const local = ci > 0 ? rawName.slice(ci + 1) : rawName;
      const node: XmlNode = {
        name: local,
        ns: nsMap[prefix] ?? '',
        attrs,
        children: [],
        text: '',
      };
      appendChild(node);
      if (!selfClose) stack.push({ node, nsMap });
      i = end + 1;
      continue;
    }

    const next = s.indexOf('<', i);
    const chunk = next === -1 ? s.slice(i) : s.slice(i, next);
    if (chunk) appendText(decodeEntities(chunk));
    i = next === -1 ? len : next;
  }

  if (stack.length) return null; // unclosed element
  return roots.length ? roots[0] : null;
}

/** First child of `node` matching namespace + local name. */
export function child(
  node: XmlNode | null | undefined,
  ns: string,
  name: string,
): XmlNode | null {
  if (!node) return null;
  for (const c of node.children) {
    if (c.ns === ns && c.name === name) return c;
  }
  return null;
}

/** All children of `node` matching namespace + local name. */
export function children(
  node: XmlNode | null | undefined,
  ns: string,
  name: string,
): XmlNode[] {
  if (!node) return [];
  return node.children.filter((c) => c.ns === ns && c.name === name);
}
