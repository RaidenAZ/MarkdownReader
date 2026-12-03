const mathEnvs = new Set([
  "equation", "equation*", "align", "align*", "gather", "gather*",
  "multline", "multline*", "flalign", "flalign*", "alignat", "alignat*", "eqnarray", "eqnarray*", "displaymath", "math"
]);
const defaultTheoremLabels = {
  theorem: "定理", lemma: "引理", proposition: "命题", corollary: "推论",
  definition: "定义", remark: "注", example: "例", axiom: "公理",
  conjecture: "猜想", proof: "证明", abstract: "摘要", notation: "记号", acknowledgments: "致谢",
  thm: "Theorem", lem: "Lemma", prop: "Proposition", cor: "Corollary",
  defn: "Definition", rem: "Remark", ax: "Axiom"
};
const symbolAccentTable = {
  '"': { a: "ä", e: "ë", i: "ï", o: "ö", u: "ü", y: "ÿ", A: "Ä", E: "Ë", I: "Ï", O: "Ö", U: "Ü" },
  "'": { a: "á", c: "ć", e: "é", i: "í", n: "ń", o: "ó", s: "ś", u: "ú", y: "ý", z: "ź", A: "Á", E: "É", I: "Í", O: "Ó", U: "Ú" },
  "`": { a: "à", e: "è", i: "ì", o: "ò", u: "ù", A: "À", E: "È", I: "Ì", O: "Ò", U: "Ù" },
  "^": { a: "â", e: "ê", i: "î", o: "ô", u: "û", A: "Â", E: "Ê", I: "Î", O: "Ô", U: "Û" },
  "~": { a: "ã", n: "ñ", o: "õ", A: "Ã", N: "Ñ", O: "Õ" },
  "=": { a: "ā", e: "ē", i: "ī", o: "ō", u: "ū" }
};
const cmdAccentTable = {
  "c": { c: "ç", C: "Ç", s: "ş", S: "Ş" },
  "v": { c: "č", s: "š", z: "ž", r: "ř", C: "Č", S: "Š", Z: "Ž" }
};
const builtinMathMacros = {
  "\\iiiint": "\\int\\!\\!\\!\\int\\!\\!\\!\\int\\!\\!\\!\\int",
  "\\idotsint": "\\int\\cdots\\int",
  "\\Hat": "\\hat",
  "\\Check": "\\check",
  "\\Tilde": "\\tilde",
  "\\Acute": "\\acute",
  "\\Grave": "\\grave",
  "\\Dot": "\\dot",
  "\\Ddot": "\\ddot",
  "\\Breve": "\\breve",
  "\\Bar": "\\bar",
  "\\Vec": "\\vec",
  "\\protect": "",
  "\\ntt": "\\ttfamily",
  "\\bslash": "\\backslash ",
  "\\theequation": "1",
  "\\alt": "\\lesssim",
  "\\agt": "\\gtrsim",
  "\\openone": "\\mathbb{1}"
};
const sectionDepth = {
  part: 1, chapter: 1, section: 2, subsection: 3, subsubsection: 4, paragraph: 5, subparagraph: 6
};

function findVerbEnd(text, index) {
  if (!text.startsWith("\\verb", index)) return -1;
  let bs = 0;
  for (let k = index - 1; k >= 0 && text[k] === "\\"; k--) bs++;
  if (bs % 2 !== 0) return -1;
  const afterVerb = text[index + 5] === "*" ? index + 6 : index + 5;
  if (afterVerb >= text.length || /[a-zA-Z]/.test(text[afterVerb])) return -1;
  const end = text.indexOf(text[afterVerb], afterVerb + 1);
  return end === -1 ? -1 : end;
}

function skipLiteralEnv(text, index) {
  const m = /^\\begin\s*\{(verbatim|lstlisting|minted)\}/.exec(text.slice(index));
  if (!m) return -1;
  const endRe = new RegExp(`\\\\end\\s*\\{${m[1]}\\}`, "g");
  endRe.lastIndex = index + m[0].length;
  const endMatch = endRe.exec(text);
  return endMatch ? endRe.lastIndex - 1 : text.length - 1;
}

function stripComments(source) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let inVerbatim = false;
  return lines.map(line => {
    if (/\\begin\s*\{(?:verbatim|lstlisting|minted)\}/.test(line)) inVerbatim = true;
    if (inVerbatim) {
      if (/\\end\s*\{(?:verbatim|lstlisting|minted)\}/.test(line)) inVerbatim = false;
      return line;
    }
    for (let i = 0; i < line.length; i++) {
      const verbEnd = findVerbEnd(line, i);
      if (verbEnd !== -1) {
        i = verbEnd;
        continue;
      }
      if (line[i] === "%") {
        let bs = 0;
        for (let k = i - 1; k >= 0 && line[k] === "\\"; k--) bs++;
        if (bs % 2 === 0) return line.slice(0, i);
      }
    }
    return line;
  }).join("\n");
}

function readGroup(text, start, open = "{", close = "}") {
  if (text[start] !== open) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "\\" && i + 1 < text.length) { i++; continue; }
    if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0) return { content: text.slice(start + 1, i), end: i + 1 };
  }
  return null;
}

function skipSpaces(text, index) {
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
}

function extractMacros(preamble) {
  const textMacros = {};
  const mathMacros = {};
  const theoremLabels = { ...defaultTheoremLabels };
  const pattern = /\\(?:re)?newcommand\*?\s*\{?(\\[a-zA-Z]+)\}?\s*(?:\[(\d+)\])?\s*/g;
  let match;
  while ((match = pattern.exec(preamble)) !== null) {
    const args = Number(match[2] || 0);
    let cursor = match.index + match[0].length;
    const optDefault = readGroup(preamble, cursor, "[", "]");
    if (optDefault) cursor = skipSpaces(preamble, optDefault.end);
    const body = readGroup(preamble, cursor);
    if (!body) continue;
    if (optDefault) {
      const normalized = body.content
        .replace(/\\relax/g, "")
        .replace(/\\ifx\s*#1\\right\s*\\left\.\\fi/g, "\\left.")
        .replace(/\\ifx[\s\S]*?\\fi/g, "")
        .replace(/#1/g, optDefault.content)
        .replace(/#2/g, "#1")
        .trim();
      mathMacros[match[1]] = normalized;
      textMacros[match[1]] = { args: 1, defaultOpt: optDefault.content, body: body.content };
      continue;
    }
    if (args === 0 || !/\\(ifx|protect|normalfont|mbox|rule)/.test(body.content)) {
      mathMacros[match[1]] = body.content;
    }
    textMacros[match[1]] = { args, body: body.content };
  }
  const opPattern = /\\DeclareMathOperator(\*?)\s*\{?(\\[a-zA-Z]+)\}?\s*\{/g;
  while ((match = opPattern.exec(preamble)) !== null) {
    const body = readGroup(preamble, match.index + match[0].length - 1);
    if (body) mathMacros[match[2]] = `\\operatorname${match[1]}{${body.content}}`;
  }
  const letPattern = /\\let\s*(\\[a-zA-Z]+)\s*=?\s*(\\[a-zA-Z]+)/g;
  while ((match = letPattern.exec(preamble)) !== null) {
    const [, alias, target] = match;
    if (mathMacros[target]) mathMacros[alias] = mathMacros[target];
    else mathMacros[alias] = target;
    if (textMacros[target]) textMacros[alias] = textMacros[target];
  }
  const thmPattern = /\\newtheorem\*?\s*\{([^}]+)\}\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g;
  while ((match = thmPattern.exec(preamble)) !== null) {
    theoremLabels[match[1].trim().toLowerCase()] = match[2].trim();
  }
  return { textMacros, mathMacros: { ...builtinMathMacros, ...mathMacros }, theoremLabels };
}

function extractMeta(source) {
  const readCommand = name => {
    const match = new RegExp(`\\\\${name}\\s*\\{`).exec(source);
    if (!match) return "";
    return readGroup(source, match.index + match[0].length - 1)?.content.trim() ?? "";
  };
  return {
    title: readCommand("title"),
    author: readCommand("author").replace(/\\and\b/g, " · ").replace(/\\\\/g, " · "),
    date: readCommand("date").replace(/\\today\b/g, "")
  };
}

function findMatchingEnd(text, envName, fromIndex) {
  const escaped = envName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const token = new RegExp(`^\\\\(begin|end)\\s*\\{${escaped}\\}`);
  const isLiteralEnv = envName === "verbatim" || envName === "lstlisting" || envName === "minted";
  let depth = 1;
  for (let i = fromIndex; i < text.length; i++) {
    const verbEnd = findVerbEnd(text, i);
    if (verbEnd !== -1) {
      i = verbEnd;
      continue;
    }
    if (!isLiteralEnv) {
      const litEnd = skipLiteralEnv(text, i);
      if (litEnd !== -1) {
        i = litEnd;
        continue;
      }
    }
    if (text[i] !== "\\") continue;
    if (text[i + 1] === "\\") {
      i++;
      continue;
    }
    const match = token.exec(text.slice(i));
    if (!match) continue;
    depth += match[1] === "begin" ? 1 : -1;
    if (depth === 0) return { bodyEnd: i, end: i + match[0].length };
    i += match[0].length - 1;
  }
  return null;
}

function preprocessMath(raw) {
  return raw
    .replace(/\\label\s*\{[^}]*\}/g, "")
    .replace(/\\nonumber\b/g, "")
    .replace(/\\shove(?:left|right)\s*\{/g, "{")
    .replace(/\\(?:leftroot|uproot)\s*\{[^}]*\}/g, "")
    .replace(/\\hdotsfor\s*(?:\[[^\]]*\])?\s*\{(\d+)\}/g, (_, cols) =>
      Array.from({ length: Math.max(1, Number(cols)) }, () => "\\dots").join(" & "))
    .replace(/\\eval\s*\[[^\]]*\]\s*/g, "\\eval")
    .replace(/\\sideset\s*\{([^}]*)\}\s*\{([^}]*)\}\s*(\\[a-zA-Z]+)/g, "{}^{$1}$3^{$2}")
    .replace(/\\text\s*\{([^{}]*\\ref\s*\{([^}]*)\}[^{}]*)\}/g, (_, inner) =>
      `\\text{${inner.replace(/\\ref\s*\{([^}]*)\}/g, "$1")}}`)
    .replace(/\\text\s*\{\s*\\cn\s*\{([^}]*)\}([^}]*)\}/g, "\\text{\\texttt{\\textbackslash $1}$2}")
    .replace(/\\cn\s*\{([^}]*)\}/g, "\\texttt{\\textbackslash $1}")
    .trim();
}

function textNode(value) { return { type: "text", value }; }

function parseInline(input, macros, depth = 0) {
  const nodes = [];
  let buffer = "";
  const flush = () => {
    if (!buffer) return;
    nodes.push(textNode(buffer.replace(/~/g, "\u00a0").replace(/``/g, "“").replace(/''/g, "”").replace(/---/g, "—").replace(/--/g, "–")));
    buffer = "";
  };
  const push = node => { flush(); nodes.push(node); };

  let i = 0;
  while (i < input.length) {
    const verbEnd = findVerbEnd(input, i);
    if (verbEnd !== -1) {
      const start = input[i + 5] === "*" ? i + 7 : i + 6;
      push({ type: "inlineCode", value: input.slice(start, verbEnd) });
      i = verbEnd + 1;
      continue;
    }
    if (input[i] === "$" && input[i + 1] !== "$") {
      let end = i + 1;
      while (end < input.length && !(input[end] === "$" && input[end - 1] !== "\\")) end++;
      if (end < input.length) {
        push({ type: "inlineMath", value: preprocessMath(input.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    if (input.startsWith("\\(", i)) {
      const end = input.indexOf("\\)", i + 2);
      if (end !== -1) {
        push({ type: "inlineMath", value: preprocessMath(input.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if (input.startsWith("\\[", i)) {
      const end = input.indexOf("\\]", i + 2);
      if (end !== -1) {
        push({ type: "inlineMath", value: preprocessMath(input.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if (input[i] === "\\") {
      if (input[i + 1] === "\\") {
        push({ type: "break" });
        i += 2;
        continue;
      }
      if (input[i + 1] === " " || input[i + 1] === "," || input[i + 1] === ";" || input[i + 1] === ":") {
        buffer += " ";
        i += 2;
        continue;
      }
      if (input[i + 1] === "@") {
        i += 2;
        continue;
      }
      if (input[i + 1] === "\n" || input[i + 1] === undefined) {
        i += 2;
        continue;
      }
      if (symbolAccentTable[input[i + 1]]) {
        const accent = input[i + 1];
        let cursor = i + 2;
        let ch = "";
        if (input[cursor] === "{") {
          const grp = readGroup(input, cursor);
          if (grp) { ch = grp.content.trim(); cursor = grp.end; }
        } else if (cursor < input.length) {
          ch = input[cursor++];
        }
        buffer += symbolAccentTable[accent][ch] ?? ch;
        i = cursor;
        continue;
      }
      if (/[%$#&_{}]/.test(input[i + 1] || "")) {
        buffer += input[i + 1];
        i += 2;
        continue;
      }
      const cmdMatch = /^\\([a-zA-Z]+)\*?/.exec(input.slice(i));
      if (cmdMatch) {
        const cmd = cmdMatch[1];
        let cursor = skipSpaces(input, i + cmdMatch[0].length);
        if (cmd === "LaTeX") { buffer += "LaTeX"; i += cmdMatch[0].length; continue; }
        if (cmd === "TeX") { buffer += "TeX"; i += cmdMatch[0].length; continue; }
        if (cmd === "AmS") { buffer += "AMS"; i += cmdMatch[0].length; continue; }
        if (cmd === "ldots" || cmd === "dots") { buffer += "…"; i += cmdMatch[0].length; continue; }
        if (cmd === "S") { buffer += "§"; i += cmdMatch[0].length; continue; }
        if (cmd === "bslash") { buffer += "\\"; i += cmdMatch[0].length; continue; }
        if (cmd === "bysame") { buffer += "———"; i += cmdMatch[0].length; continue; }
        if (cmdAccentTable[cmd]) {
          const grp = readGroup(input, cursor);
          if (grp) {
            const ch = grp.content.trim();
            buffer += cmdAccentTable[cmd][ch] ?? ch;
            i = grp.end;
            continue;
          }
        }
        if (cmd === "verb" && i + 5 < input.length) {
          const delim = input[i + 5];
          const end = input.indexOf(delim, i + 6);
          if (end !== -1) {
            push({ type: "inlineCode", value: input.slice(i + 6, end) });
            i = end + 1;
            continue;
          }
        }
        if (cmd === "textbf" || cmd === "bf") {
          const grp = readGroup(input, cursor);
          if (grp) { push({ type: "strong", children: parseInline(grp.content, macros) }); i = grp.end; continue; }
        }
        if (cmd === "textit" || cmd === "emph" || cmd === "it") {
          const grp = readGroup(input, cursor);
          if (grp) { push({ type: "emphasis", children: parseInline(grp.content, macros) }); i = grp.end; continue; }
        }
        if (cmd === "texttt" || cmd === "code") {
          const grp = readGroup(input, cursor);
          if (grp) { push({ type: "inlineCode", value: grp.content }); i = grp.end; continue; }
        }
        if (cmd === "sout" || cmd === "st") {
          const grp = readGroup(input, cursor);
          if (grp) { push({ type: "delete", children: parseInline(grp.content, macros) }); i = grp.end; continue; }
        }
        if (cmd === "url") {
          const grp = readGroup(input, cursor);
          if (grp) { push({ type: "link", url: grp.content.trim(), children: [textNode(grp.content.trim())] }); i = grp.end; continue; }
        }
        if (cmd === "href") {
          const urlGrp = readGroup(input, cursor);
          const textGrp = urlGrp ? readGroup(input, skipSpaces(input, urlGrp.end)) : null;
          if (urlGrp && textGrp) {
            push({ type: "link", url: urlGrp.content.trim(), children: parseInline(textGrp.content, macros) });
            i = textGrp.end;
            continue;
          }
        }
        if (cmd === "includegraphics") {
          const opt = readGroup(input, cursor, "[", "]");
          if (opt) cursor = skipSpaces(input, opt.end);
          const grp = readGroup(input, cursor);
          if (grp) {
            push({ type: "image", url: grp.content.trim(), alt: grp.content.trim() });
            i = grp.end;
            continue;
          }
        }
        if (cmd === "cite" || cmd === "citep" || cmd === "citet") {
          const opt = readGroup(input, cursor, "[", "]");
          if (opt) cursor = skipSpaces(input, opt.end);
          const grp = readGroup(input, cursor);
          if (grp) {
            push({ type: "inlineCode", value: `[${grp.content.trim()}]` });
            i = grp.end;
            continue;
          }
        }
        if (cmd === "ref" || cmd === "eqref" || cmd === "autoref") {
          const grp = readGroup(input, cursor);
          if (grp) {
            const refText = cmd === "eqref" ? `(${grp.content.trim()})` : grp.content.trim();
            push({ type: "inlineCode", value: refText });
            i = grp.end;
            continue;
          }
        }
        if (cmd === "footnote") {
          const grp = readGroup(input, cursor);
          if (grp) {
            push({ type: "emphasis", children: [textNode("（注："), ...parseInline(grp.content, macros), textNode("）")] });
            i = grp.end;
            continue;
          }
        }
        if (cmd === "label" || cmd === "index" || cmd === "hspace" || cmd === "vspace" || cmd === "centering" || cmd === "noindent") {
          const grp = readGroup(input, cursor);
          i = grp ? grp.end : i + cmdMatch[0].length;
          continue;
        }
        if (depth < 6 && macros[`\\${cmd}`]) {
          const def = macros[`\\${cmd}`];
          if (def.args === 0) {
            for (const node of parseInline(def.body, macros, depth + 1)) push(node);
            i += cmdMatch[0].length;
            continue;
          }
          let argCursor = cursor;
          let endCursor = cursor;
          const args = [];
          if (def.defaultOpt !== undefined) {
            const opt = readGroup(input, argCursor, "[", "]");
            if (opt) { args.push(opt.content); endCursor = opt.end; argCursor = skipSpaces(input, opt.end); }
            else args.push(def.defaultOpt);
          }
          let ok = true;
          while (args.length < def.args) {
            const argGrp = readGroup(input, argCursor);
            if (!argGrp) { ok = false; break; }
            args.push(argGrp.content);
            endCursor = argGrp.end;
            argCursor = skipSpaces(input, argGrp.end);
          }
          if (ok) {
            let expanded = def.body;
            args.forEach((val, idx) => { expanded = expanded.replaceAll(`#${idx + 1}`, val); });
            if (/\\(ntt|ttfamily)/.test(expanded) && !/\\(ref|eqref|cite)\b/.test(expanded)) {
              const plain = expanded
                .replace(/\\(?:protect|ntt|normalfont|ttfamily)/g, "")
                .replace(/\\bslash/g, "\\")
                .replace(/[{}]/g, "")
                .trim();
              push({ type: "inlineCode", value: plain });
            } else {
              for (const node of parseInline(expanded, macros, depth + 1)) push(node);
            }
            i = endCursor;
            continue;
          }
        }
        const grp = readGroup(input, cursor);
        if (grp && ["textrm", "textsf", "textsc", "textup", "underline", "textcolor", "text", "mbox", "lowercase", "uppercase"].includes(cmd)) {
          const contentGrp = cmd === "textcolor" ? readGroup(input, skipSpaces(input, grp.end)) : grp;
          if (contentGrp) {
            for (const node of parseInline(contentGrp.content, macros, depth + 1)) push(node);
            i = contentGrp.end;
            continue;
          }
        }
        i += cmdMatch[0].length;
        continue;
      }
    }
    if (input[i] === "{" || input[i] === "}") { i++; continue; }
    buffer += input[i++];
  }
  flush();
  return nodes.length ? nodes : [textNode("")];
}

function parseList(body, ordered, macros, theoremLabels, rawSource = "") {
  const parts = [];
  let envDepth = 0;
  let itemStart = -1;
  for (let i = 0; i < body.length; i++) {
    const verbEnd = findVerbEnd(body, i);
    if (verbEnd !== -1) {
      i = verbEnd;
      continue;
    }
    const litEnd = skipLiteralEnv(body, i);
    if (litEnd !== -1) {
      i = litEnd;
      continue;
    }
    if (body[i] !== "\\") continue;
    if (body[i + 1] === "\\") {
      i++;
      continue;
    }
    const envMatch = /^\\(begin|end)\s*\{[^}]+\}/.exec(body.slice(i));
    if (envMatch) {
      envDepth += envMatch[1] === "begin" ? 1 : -1;
      i += envMatch[0].length - 1;
      continue;
    }
    if (envDepth === 0) {
      const itemMatch = /^\\item\b/.exec(body.slice(i));
      if (itemMatch) {
        if (itemStart !== -1) parts.push(body.slice(itemStart, i));
        itemStart = i + itemMatch[0].length;
        i = itemStart - 1;
      }
    }
  }
  if (itemStart !== -1) parts.push(body.slice(itemStart));

  return {
    type: "list",
    ordered,
    start: 1,
    children: parts.map(raw => {
      let text = raw.trim();
      const opt = readGroup(text, 0, "[", "]");
      if (opt) text = `\\textbf{${opt.content}} ${text.slice(opt.end).trim()}`;
      const children = parseBlocks(text, macros, theoremLabels, rawSource);
      return {
        type: "listItem",
        children: children.length ? children : [{ type: "paragraph", children: [textNode("")] }]
      };
    })
  };
}

function parseTabular(body, macros) {
  const cleaned = body.replace(/\\(?:hline|toprule|midrule|bottomrule|cline\{[^}]*\})/g, "").trim();
  const rows = cleaned.split(/\\\\/).map(row => row.trim()).filter(Boolean);
  if (!rows.length) return { type: "code", lang: "latex", value: body.trim() };
  return {
    type: "table",
    align: [],
    children: rows.map(row => ({
      type: "tableRow",
      children: row.split(/(?<!\\)&/).map(cell => ({
        type: "tableCell",
        children: parseInline(cell.trim(), macros)
      }))
    }))
  };
}

function findRawSlice(rawSource, cleanedSnippet) {
  if (!rawSource) return cleanedSnippet.trim();
  const firstLine = cleanedSnippet.split("\n")[0].trim();
  if (!firstLine) return cleanedSnippet.trim();
  const escaped = firstLine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...rawSource.matchAll(new RegExp(`^[ \\t]*${escaped}`, "gm"))];
  const idx = matches.length ? matches[matches.length - 1].index : -1;
  return idx !== -1 ? rawSource.slice(idx).trim() : cleanedSnippet.trim();
}

function parseBlocks(body, macros, theoremLabels, rawSource = "") {
  const blocks = [];
  let paragraph = [];
  const flushParagraph = () => {
    const text = paragraph.join(" ").trim();
    paragraph = [];
    if (!text) return;
    blocks.push({ type: "paragraph", children: parseInline(text, macros) });
  };

  let i = 0;
  while (i < body.length) {
    while (i < body.length && (body[i] === " " || body[i] === "\t")) i++;
    if (i >= body.length) break;
    if (body[i] === "\n") {
      flushParagraph();
      i++;
      continue;
    }
    if (body[i] === "{") {
      const grp = readGroup(body, i);
      if (grp && /\\begin\s*\{|\\\[|\$\$/.test(grp.content)) {
        flushParagraph();
        const stripped = grp.content.replace(/^[\s\S]*?(?=\\begin\s*\{|\\\[|\$\$)/, "");
        blocks.push(...parseBlocks(stripped.trim(), macros, theoremLabels));
        i = grp.end;
        continue;
      }
    }

    if (/^\\makeatletter\b/.test(body.slice(i))) {
      const endIdx = body.indexOf("\\makeatother", i + 13);
      if (endIdx !== -1) {
        flushParagraph();
        i = endIdx + 12;
        continue;
      }
    }
    if (/^\\iffalse\b/.test(body.slice(i))) {
      const endIdx = body.indexOf("\\fi", i + 8);
      if (endIdx !== -1) {
        flushParagraph();
        i = endIdx + 3;
        continue;
      }
    }

    if (body.startsWith("$$", i)) {
      const end = body.indexOf("$$", i + 2);
      if (end !== -1) {
        flushParagraph();
        blocks.push({ type: "math", value: preprocessMath(body.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if (body.startsWith("\\[", i)) {
      const end = body.indexOf("\\]", i + 2);
      if (end !== -1) {
        flushParagraph();
        blocks.push({ type: "math", value: preprocessMath(body.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    const skipCmd = /^\\(markboth|renewcommand|newcommand|setlength|pagestyle|thispagestyle|hfuzz|numberwithin)\b/.exec(body.slice(i));
    if (skipCmd) {
      let cursor = skipSpaces(body, i + skipCmd[0].length);
      while (cursor < body.length && (body[cursor] === "{" || body[cursor] === "[")) {
        const g = body[cursor] === "{" ? readGroup(body, cursor) : readGroup(body, cursor, "[", "]");
        if (!g) break;
        cursor = skipSpaces(body, g.end);
      }
      i = cursor;
      continue;
    }

    const secMatch = /^\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*/.exec(body.slice(i));
    if (secMatch) {
      let cursor = i + secMatch[0].length;
      const opt = readGroup(body, cursor, "[", "]");
      if (opt) cursor = skipSpaces(body, opt.end);
      const grp = readGroup(body, cursor);
      if (grp) {
        flushParagraph();
        blocks.push({ type: "heading", depth: sectionDepth[secMatch[1]], children: parseInline(grp.content.trim(), macros) });
        i = grp.end;
        continue;
      }
    }

    if (/^\\(?:maketitle|tableofcontents|newpage|clearpage|pagebreak|par)\b/.test(body.slice(i))) {
      flushParagraph();
      const m = /^\\[a-zA-Z]+/.exec(body.slice(i));
      if (m[0] === "\\newpage" || m[0] === "\\clearpage") blocks.push({ type: "thematicBreak" });
      i += m[0].length;
      continue;
    }

    const beginMatch = /^\\begin\s*\{([^}]+)\}/.exec(body.slice(i));
    if (beginMatch) {
      const env = beginMatch[1].trim();
      const afterBegin = i + beginMatch[0].length;
      const endInfo = findMatchingEnd(body, env, afterBegin);
      if (!endInfo) {
        flushParagraph();
        blocks.push({ type: "code", lang: "latex", value: findRawSlice(rawSource, body.slice(i)) });
        break;
      }
      flushParagraph();
      let envBody = body.slice(afterBegin, endInfo.bodyEnd);
      const opt = readGroup(envBody, skipSpaces(envBody, 0), "[", "]");
        const optTitle = opt ? opt.content.trim() : "";
        if (opt && !mathEnvs.has(env) && env !== "tabular") envBody = envBody.slice(opt.end);

        if (mathEnvs.has(env)) {
          const bare = env.replace(/\*$/, "");
          let cleanedMath = preprocessMath(envBody);
          if (bare === "eqnarray") cleanedMath = cleanedMath.replace(/\s*&\s*([^&]*?)\s*&\s*/g, " &$1 ");
          const katexEnv = bare === "multline" ? "gathered" : bare === "flalign" || bare === "eqnarray" ? "align" : bare;
          const wrapped = katexEnv === "equation" || katexEnv === "displaymath" || katexEnv === "math"
            ? cleanedMath
            : katexEnv === "gathered"
              ? `\\begin{gathered} ${cleanedMath} \\end{gathered}`
              : `\\begin{${katexEnv}*} ${cleanedMath} \\end{${katexEnv}*}`;
          blocks.push({ type: "math", value: wrapped });
        } else if (env === "subequations" || env === "widetext" || env === "ruledtabular" || env === "em") {
          blocks.push(...parseBlocks(envBody.trim(), macros, theoremLabels, rawSource));
        } else if (env === "verse") {
          blocks.push({ type: "blockquote", children: parseBlocks(envBody.trim(), macros, theoremLabels, rawSource) });
        } else if (env === "thebibliography") {
          const widthArg = readGroup(envBody, skipSpaces(envBody, 0));
          const bibBody = widthArg ? envBody.slice(widthArg.end) : envBody;
          const entries = bibBody.split(/\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/);
          const items = [];
          for (let idx = 1; idx < entries.length; idx += 2) {
            const key = entries[idx].trim();
            const content = (entries[idx + 1] || "").replace(/\s+/g, " ").trim();
            items.push({
              type: "listItem",
              children: [{ type: "paragraph", children: [{ type: "inlineCode", value: `[${key}]` }, textNode(" "), ...parseInline(content, macros)] }]
            });
          }
          blocks.push({ type: "heading", depth: 2, children: [textNode("References")] });
          if (items.length) blocks.push({ type: "list", ordered: false, children: items });
        } else if (env === "itemize" || env === "enumerate" || env === "description") {
          blocks.push(parseList(envBody, env === "enumerate", macros, theoremLabels, rawSource));
        } else if (env === "verbatim" || env === "lstlisting" || env === "minted") {
          let codeLang = "latex";
          if (env === "minted") {
            const langGrp = readGroup(envBody, skipSpaces(envBody, 0));
            if (langGrp) {
              codeLang = langGrp.content.trim().toLowerCase();
              envBody = envBody.slice(langGrp.end);
            }
          } else {
            const langMatch = /language\s*=\s*([a-zA-Z0-9#+-]+)/i.exec(optTitle);
            if (langMatch) codeLang = langMatch[1].toLowerCase();
          }
          blocks.push({ type: "code", lang: codeLang, value: envBody.replace(/^\n|\n$/g, "") });
        } else if (env === "quote" || env === "quotation") {
          blocks.push({ type: "blockquote", children: parseBlocks(envBody.trim(), macros, theoremLabels, rawSource) });
        } else if (env === "tabular") {
          const colSpec = readGroup(envBody, skipSpaces(envBody, 0));
          blocks.push(parseTabular(colSpec ? envBody.slice(colSpec.end) : envBody, macros));
        } else if (env === "figure" || env === "figure*" || env === "table" || env === "table*" || env === "center" || env === "video") {
          const captionMatch = /\\caption\s*\{/.exec(envBody);
          let caption = "";
          if (captionMatch) {
            const capGrp = readGroup(envBody, captionMatch.index + captionMatch[0].length - 1);
            if (capGrp) {
              caption = capGrp.content.trim();
              envBody = envBody.slice(0, captionMatch.index) + envBody.slice(capGrp.end);
            }
          }
          blocks.push(...parseBlocks(envBody.trim(), macros, theoremLabels, rawSource));
          if (caption) blocks.push({ type: "blockquote", children: [{ type: "paragraph", children: parseInline(`\\textbf{图/表注：} ${caption}`, macros) }] });
        } else if (theoremLabels[env.toLowerCase()]) {
          const label = theoremLabels[env.toLowerCase()];
          const heading = optTitle ? `${label}（${optTitle}）` : label;
          const inner = parseBlocks(envBody.trim(), macros, theoremLabels, rawSource);
          blocks.push({
            type: "blockquote",
            children: [{ type: "paragraph", children: [{ type: "strong", children: parseInline(heading, macros) }] }, ...inner]
          });
        } else {
          blocks.push({ type: "code", lang: "latex", value: body.slice(i, endInfo.end).trim() });
        }
      i = endInfo.end;
      continue;
    }

    const nextLine = body.indexOf("\n", i);
    let end = nextLine === -1 ? body.length : nextLine;
    let inlineEnv = -1;
    for (let k = i; k < end; k++) {
      const verbEnd = findVerbEnd(body, k);
      if (verbEnd !== -1) { k = verbEnd; continue; }
      if (body[k] === "$" && body[k + 1] !== "$") {
        let mEnd = k + 1;
        while (mEnd < body.length && !(body[mEnd] === "$" && body[mEnd - 1] !== "\\")) mEnd++;
        if (mEnd < body.length) { k = mEnd; continue; }
      }
      if (body.startsWith("\\(", k)) {
        const mEnd = body.indexOf("\\)", k + 2);
        if (mEnd !== -1) { k = mEnd + 1; continue; }
      }
      if (body[k] === "\\" && body[k + 1] === "\\") { k++; continue; }
      if (body[k] === "\\" && /^\\begin\s*\{[^}]+\}/.test(body.slice(k, end))) {
        inlineEnv = k;
        break;
      }
    }
    if (inlineEnv !== -1) {
      const before = body.slice(i, inlineEnv).trim();
      if (before) paragraph.push(before);
      flushParagraph();
      i = inlineEnv;
      continue;
    }
    const line = body.slice(i, end).trim();
    if (line) paragraph.push(line);
    i = nextLine === -1 ? body.length : nextLine + 1;
  }
  flushParagraph();
  return blocks;
}

export function parseLatexToMdast(rawText) {
  const cleaned = stripComments(rawText);
  const docStart = /\\begin\s*\{document\}/.exec(cleaned);
  const docEnd = /\\end\s*\{document\}/.exec(cleaned);
  const preamble = docStart ? cleaned.slice(0, docStart.index) : "";
  const body = docStart
    ? cleaned.slice(docStart.index + docStart[0].length, docEnd ? docEnd.index : cleaned.length)
    : cleaned;

  const { textMacros, mathMacros, theoremLabels } = extractMacros(preamble);
  const meta = extractMeta(cleaned);
  const nodes = [];
  if (meta.title) nodes.push({ type: "heading", depth: 1, children: parseInline(meta.title, textMacros) });
  const subtitle = [meta.author, meta.date].filter(Boolean).join(" · ");
  if (subtitle) nodes.push({ type: "blockquote", children: [{ type: "paragraph", children: parseInline(subtitle, textMacros) }] });
  nodes.push(...parseBlocks(body.trim(), textMacros, theoremLabels, rawText));
  return { children: nodes, macros: mathMacros };
}
