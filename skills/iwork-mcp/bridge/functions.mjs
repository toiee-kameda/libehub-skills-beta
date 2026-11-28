// Shrinks the app's list_functions result and answers describe_functions.
//
// The app's list_functions returns its whole JavaScript API as TypeScript
// declarations: about 260,000 characters for Keynote, most of it type
// definitions. That is far more than a model can take in one tool result, so the
// bridge returns a compact index (one line per function) and serves the full
// declarations a function needs through describe_functions.
//
// Everything here is derived at run time from the app's own output; nothing
// from the app is stored in the bundle.

// Results shorter than this are passed through unchanged.
export const COMPACT_THRESHOLD = 30000;
// describe_functions stops adding referenced types past this many characters.
const DESCRIBE_BUDGET = 40000;
const SUMMARY_MAX = 180;

const DECL = /^(?:declare\s+)?(?:export\s+)?(const|let|var|interface|type|enum|class|namespace|function)\s+([A-Za-z_$][\w$]*)/;
const MEMBER = /^ {4}([A-Za-z_$][\w$]*)\s*[?]?\s*[(<:]/;

// Splits the declarations into namespaces (`declare const slides: {...}`, each
// holding the functions) and named types (interfaces, type aliases, enums).
export function parseApi(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const types = new Map(); // name -> declaration text, with its doc comment
  const namespaces = []; // { name, doc, members: [{ name, doc, sig }] }
  let doc = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('/**')) {
      doc = [];
      while (i < lines.length) {
        doc.push(lines[i]);
        if (lines[i].includes('*/')) break;
        i++;
      }
      i++;
      continue;
    }
    const m = DECL.exec(line);
    if (!m) {
      if (line.trim()) doc = [];
      i++;
      continue;
    }
    const [, kind, name] = m;
    const body = [line];
    if (line.trimEnd().endsWith('{')) {
      i++;
      while (i < lines.length && !/^\};?\s*$/.test(lines[i])) body.push(lines[i++]);
      if (i < lines.length) body.push(lines[i]);
    } else {
      while (i < lines.length && !lines[i].trimEnd().endsWith(';') && !(i + 1 < lines.length && DECL.test(lines[i + 1]))) {
        body.push(lines[++i]);
      }
    }
    i++;
    if (kind === 'const' || kind === 'let' || kind === 'var' || kind === 'namespace') {
      namespaces.push({ name, doc: summary(doc), members: parseMembers(body.slice(1, -1)) });
    } else {
      types.set(name, [...doc, ...body].join('\n'));
    }
    doc = [];
  }
  return { types, namespaces };
}

// True when the parse accounts for every object in the text and every object
// has functions. Anything else means the format is not the one this parser
// knows, and the caller should leave the app's result alone.
export function looksComplete(text, api) {
  const objects = text.match(/^(?:declare\s+)?(?:export\s+)?(?:const|let|var|namespace)\s+[A-Za-z_$][\w$]*/gm) || [];
  return api.namespaces.length > 0 && objects.length === api.namespaces.length && api.namespaces.every((ns) => ns.members.length > 0);
}

function parseMembers(lines) {
  const members = [];
  let doc = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^ {4}\/\*\*/.test(line)) {
      doc = [];
      for (; i < lines.length; i++) {
        doc.push(lines[i]);
        if (lines[i].includes('*/')) break;
      }
      continue;
    }
    const m = MEMBER.exec(line);
    if (!m) continue;
    const sig = [line.trim()];
    while (!sig.at(-1).endsWith(';') && i + 1 < lines.length && !MEMBER.test(lines[i + 1])) sig.push(lines[++i].trim());
    members.push({ name: m[1], doc: doc.join('\n'), sig: sig.join(' ') });
    doc = [];
  }
  return members;
}

// First sentence of a doc comment, without tags.
function summary(docLines) {
  const text = (Array.isArray(docLines) ? docLines : String(docLines).split('\n'))
    .map((l) => l.replace(/^\s*\/\*\*\s?/, '').replace(/\s*\*\/\s*$/, '').replace(/^\s*\*\s?/, ''))
    .filter((l) => l && !l.startsWith('@'))
    .join(' ')
    .trim();
  const first = text.match(/^.*?[.。](?=\s|$)/)?.[0] || text;
  return first.length > SUMMARY_MAX ? `${first.slice(0, SUMMARY_MAX - 1)}…` : first;
}

function shortSig(sig) {
  return sig.replace(/;$/, '').replace(/\s+/g, ' ');
}

export function compactIndex(api, appName) {
  const count = api.namespaces.reduce((n, ns) => n + ns.members.length, 0);
  const out = [
    `${appName} JavaScript API — compact index (${api.namespaces.length} objects, ${count} functions, ${api.types.size} types).`,
    'The iwork-mcp-bridge shortened this list: the full declarations are too long for one result.',
    'Each line is `object.function(params): returns — first sentence of its documentation`.',
    'Call functions through their object, e.g. `await slides.getSlides()`.',
    'Before calling a function for the first time, call describe_functions with its name (e.g. ["slides.getSlideImage"])',
    'or a whole object (e.g. ["text"]) to read its full documentation and every parameter and result type it uses.',
    'Type names alone (e.g. ["TSWPTextStyleProperties"]) work too. Ask for several names in one call.',
    '',
  ];
  for (const ns of api.namespaces) {
    out.push(`## ${ns.name}${ns.doc ? ` — ${ns.doc}` : ''}`);
    for (const m of ns.members) {
      const s = summary(m.doc);
      out.push(`${ns.name}.${shortSig(m.sig)}${s ? ` — ${s}` : ''}`);
    }
    out.push('');
  }
  return out.join('\n');
}

// names: "slides", "slides.getSlides", or a type name.
export function describe(api, names) {
  const byNs = new Map(api.namespaces.map((ns) => [ns.name, ns]));
  const sections = [];
  const unknown = [];
  const seeds = [];
  for (const raw of names) {
    const name = String(raw).trim().replace(/\(\)$/, '');
    if (!name) continue;
    const [nsName, fn] = name.split('.', 2);
    const ns = byNs.get(nsName);
    if (ns && !fn) {
      const body = ns.members.map((m) => indent(`${m.doc ? `${m.doc}\n` : ''}${m.sig}`)).join('\n\n');
      sections.push(`// ${ns.name}${ns.doc ? ` — ${ns.doc}` : ''}\ndeclare const ${ns.name}: {\n${body}\n};`);
      seeds.push(...ns.members.map(splitSig));
    } else if (ns && fn) {
      const m = ns.members.find((x) => x.name === fn);
      if (!m) {
        unknown.push(name);
        continue;
      }
      const text = `${m.doc ? `${m.doc}\n` : ''}${m.sig}`;
      sections.push(`// ${ns.name}.${m.name}\n${text.replace(/^ {4}/gm, '')}`);
      seeds.push(splitSig(m));
    } else if (api.types.has(name)) {
      seeds.push({ input: name, output: '' });
    } else {
      unknown.push(name);
    }
  }

  // Types the requested functions take, followed all the way down, so every
  // parameter can be written. Result types are shown one level deep only:
  // following them pulls in most of the API.
  const included = new Set();
  const omitted = new Set();
  let size = sections.join('\n\n').length;
  const add = (t, follow) => {
    if (included.has(t)) return;
    const decl = api.types.get(t);
    if (size + decl.length > DESCRIBE_BUDGET && included.size > 0) {
      omitted.add(t);
      return;
    }
    omitted.delete(t);
    included.add(t);
    size += decl.length;
    for (const r of referencedTypes(api, decl)) {
      if (follow) add(r, true);
      else if (!included.has(r)) omitted.add(r);
    }
  };
  for (const s of seeds) for (const t of referencedTypes(api, s.input)) add(t, true);
  for (const s of seeds) for (const t of referencedTypes(api, s.output)) add(t, false);
  for (const t of included) omitted.delete(t);

  const out = [...sections];
  if (included.size) out.push(`// Types used above\n${[...included].map((t) => api.types.get(t)).join('\n\n')}`);
  if (omitted.size) out.push(`// More types these mention; ask describe_functions for any you need by name:\n// ${[...omitted].join(', ')}`);
  if (unknown.length) {
    out.push(
      `// Unknown names: ${unknown.join(', ')}. Use object.function as listed by list_functions, an object name, or a type name.`,
    );
  }
  return out.join('\n\n');
}

// Parameters (and the doc comment) vs. the result type of one function.
function splitSig(m) {
  const cut = m.sig.lastIndexOf('):');
  if (cut === -1) return { input: `${m.doc}\n${m.sig}`, output: '' };
  return { input: `${m.doc}\n${m.sig.slice(0, cut)}`, output: m.sig.slice(cut + 2) };
}

function referencedTypes(api, text) {
  if (api.types.has(text)) return [text];
  const found = [];
  for (const word of text.match(/\b[A-Za-z_$][\w$]*\b/g) || []) {
    if (api.types.has(word) && !found.includes(word)) found.push(word);
  }
  return found;
}

function indent(text) {
  return text
    .split('\n')
    .map((l) => (l.startsWith('    ') ? l : `    ${l.trimStart()}`))
    .join('\n');
}

export function describeTool(app) {
  return {
    name: 'describe_functions',
    description:
      `Returns the full documentation and TypeScript declarations for ${app.name} JavaScript API functions, ` +
      'together with every type their parameters and results use. list_functions shows only a one-line index; ' +
      'call this before using a function for the first time. Pass several names at once. ' +
      '(Provided by iwork-mcp-bridge.)',
    inputSchema: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Functions as "object.function" (e.g. "slides.getSlideImage"), whole objects (e.g. "text"), or type names (e.g. "TSWPTextStyleProperties").',
        },
      },
      required: ['names'],
    },
  };
}
