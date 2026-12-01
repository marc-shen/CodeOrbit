// Discord renders a Markdown subset, without GFM tables. Adapt only display
// text; the stored output and downloadable source remain unchanged.
function cells(line: string): string[] {
  const result: string[] = [];
  let cell = ''; let code = 0;
  const text = line.trim();
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '\\' && i + 1 < text.length) { cell += char + text[++i]; continue; }
    if (char === '`') {
      let length = 1; while (text[i + length] === '`') length++;
      if (!code) code = length; else if (code === length) code = 0;
      cell += '`'.repeat(length); i += length - 1; continue;
    }
    if (char === '|' && !code) { result.push(cell.trim()); cell = ''; }
    else cell += char;
  }
  result.push(cell.trim());
  if (text.startsWith('|') && !result[0]) result.shift();
  if (result.length > 1 && !result[result.length - 1]) result.pop();
  return result;
}

const bold = (text: string): string => text.startsWith('**') && text.endsWith('**') ? text : `**${text || '—'}**`;

export function discordMarkdown(text: string): string {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const output: string[] = [];
  let fence: {char: string; length: number} | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      output.push(line);
      if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = {char: marker[1]![0]!, length: marker[1]!.length}; output.push(line); continue; }
    if (!/^ {0,3}\S/.test(line)) { output.push(line); continue; }
    const header = cells(line);
    const separator = cells(lines[i + 1] ?? '');
    if (header.length >= 2 && header.length === separator.length && separator.every(value => /^:?-{3,}:?$/.test(value))) {
      const rows: string[][] = [];
      let next = i + 2;
      for (; next < lines.length; next++) {
        const row = cells(lines[next]!);
        if (row.length !== header.length || !lines[next]!.trim()) break;
        rows.push(row);
      }
      output.push(bold(header.join(' · ')), '');
      for (const row of rows) {
        if (row.length === 2) output.push(`- ${bold(row[0]!)}：${row[1] || '—'}`);
        else {
          output.push(`- ${bold(row[0]!)}`);
          for (let column = 1; column < row.length; column++) output.push(`  ${header[column]}：${row[column] || '—'}`);
          output.push('');
        }
      }
      i = next - 1;
    } else output.push(line.replace(/^( {0,3})#{4,6} /, '$1### ').replace(/^(\s*[-*] )\[([ xX])\] /, (_, prefix: string, check: string) => `${prefix}${check === ' ' ? '⬜' : '✅'} `));
  }
  return output.join('\n');
}
