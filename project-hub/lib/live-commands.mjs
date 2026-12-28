function tokens(code) {
  const out = []; let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (/\s/.test(c)) { i++; continue; }
    if (code.startsWith('//', i)) { i = code.indexOf('\n', i + 2); if (i < 0) break; continue; }
    if (code.startsWith('/*', i)) { const end = code.indexOf('*/', i + 2); if (end < 0) break; i = end + 2; continue; }
    if ('"\'`'.includes(c)) {
      let value = ''; i++;
      while (i < code.length && code[i] !== c) { if (code[i] === '\\' && i + 1 < code.length) { value += code.slice(i, i + 2); i += 2; } else value += code[i++]; }
      i++; out.push({ type: 'string', value }); continue;
    }
    const id = code.slice(i).match(/^[A-Za-z_$][\w$]*/);
    if (id) { out.push({ type: 'id', value: id[0] }); i += id[0].length; }
    else { out.push({ type: 'punct', value: c }); i++; }
  }
  return out;
}
export function execShellCommands(code) {
  const ts = tokens(String(code || '')), commands = [];
  for (let i = 0; i + 4 < ts.length; i++) {
    if (ts[i].type !== 'id' || ts[i].value !== 'tools' || ts[i + 1].value !== '.' || ts[i + 2].value !== 'exec_command' || ts[i + 3].value !== '(' || ts[i + 4].value !== '{') continue;
    let depth = 1;
    for (let j = i + 5; j < ts.length && depth; j++) {
      const token = ts[j];
      if (depth === 1 && ['cmd', 'command'].includes(token.value) && ts[j + 1]?.value === ':' && ts[j + 2]?.type === 'string') commands.push(ts[j + 2].value);
      if (token.type === 'punct' && ['{', '[', '('].includes(token.value)) depth++;
      if (token.type === 'punct' && ['}', ']', ')'].includes(token.value)) depth--;
    }
  }
  return commands;
}
export function shellStatements(command) {
  const lines = String(command || '').split('\n'), statements = []; let here = '', quote = '', part = '';
  for (const line of lines) {
    if (here) { if (line.trim() === here) here = ''; continue; }
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (!quote && c === '@' && /['"]/.test(line[i + 1] || '') && !line.slice(i + 2).trim()) { here = line[i + 1] + '@'; break; }
      if (c === '`') { part += c + (line[++i] || ''); continue; }
      if (quote) { part += c; if (c === quote) { if (line[i + 1] === quote) part += line[++i]; else quote = ''; } continue; }
      if (c === "'" || c === '"') { quote = c; part += c; continue; }
      if (c === '#') break;
      if (c === ';' || c === '|') { statements.push(part); part = ''; continue; }
      part += c;
    }
    if (!quote) { statements.push(part); part = ''; } else part += '\n';
  }
  if (part && !quote) statements.push(part);
  return statements;
}
