// Keep the indentation and empty rows that position the drawing.
export function trimRows(text) {
  return text.split('\n').map(row => {
    let end = row.length;
    while (end && (row[end - 1] === ' ' || row[end - 1] === '\u2800')) end--;
    return row.slice(0, end);
  }).join('\n');
}

export function discordMessage(text) {
  // Runs of backticks in the artwork must not close the code block.
  const body = text.replace(/``(?=`)/g, '``\u200b');
  return '```\n' + body + '\n```';
}
