/**
 * Spot a one-edit typo on the first word of something that is otherwise SQL.
 * Example: "ELECT SUM(amount) FROM sales" → SELECT.
 * Exact keywords are left alone. Ordinary sentences are left alone.
 */

const STARTERS = ['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE'];

function levenshtein(a, b) {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp = Array.from({ length: rows }, () => new Array(cols).fill(0));
  for (let i = 0; i < rows; i += 1) dp[i][0] = i;
  for (let j = 0; j < cols; j += 1) dp[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}

function looksLikeSqlRest(rest) {
  return /(\*|\(|\b(FROM|WHERE|JOIN|GROUP|ORDER|HAVING|UNION|INTO|SET|VALUES|SUM|COUNT|AVG|MIN|MAX)\b)/i.test(rest || '');
}

function suggestLeadingSqlTypo(text) {
  const raw = String(text || '').trim();
  const match = raw.match(/^([A-Za-z]{2,12})(\b[\s\S]*)$/);
  if (!match) return null;
  const word = match[1].toUpperCase();
  if (STARTERS.indexOf(word) !== -1) return null;
  if (!looksLikeSqlRest(match[2])) return null;
  let best = null;
  for (const keyword of STARTERS) {
    if (levenshtein(word, keyword) === 1) {
      best = keyword;
      break;
    }
  }
  if (!best) return null;
  return { from: match[1], to: best, sql: best + match[2] };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { suggestLeadingSqlTypo };
}
