/**
 * The migration guard: an automatic check that an AI employee's change never loses data or
 * breaks the running app through a database migration. It reads the migration files the
 * change adds or edits and finds destructive steps (dropping, emptying, renaming or retyping
 * tables and columns, deleting or updating every row). A risky change goes back to the coding
 * agent like a failing check, to be made additive; it is never pushed.
 *
 * Down migrations are left out: undoing a new table drops it, and that is expected.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { changedSinceHead, fileAtHead } from './git';

export interface MigrationRisk {
  path: string;
  /** What is risky, in plain words: "drops a column". */
  findings: string[];
}

/** The check's name, as it shows in the checks and the pull request. */
export const MIGRATION_GUARD = 'migration guard';

const CODE_FILE = /\.(sql|[cm]?[jt]s)$/i;

/** A migration file, by where it lives or how it is named. */
export function isMigrationPath(path: string): boolean {
  if (!CODE_FILE.test(path) || /\.d\.ts$|\.(test|spec)\.[cm]?[jt]s$/i.test(path)) return false;
  return /(^|\/)(migrations?|migrate)\//i.test(path) || /(^|\/)\d{3,}[_-][^/]*\.sql$/i.test(path);
}

/** Only the "up" part: the down part of a migration undoes it, so dropping there is fine. */
export function upPart(path: string, content: string): string | null {
  if (/\.sql$/i.test(path)) {
    if (/(^|[/._-])down\.sql$/i.test(path)) return null;
    const down = content.search(/^\s*--\s*(?:\+?\s*migrate:?\s*down|\+goose\s+down)/im);
    return down >= 0 ? content.slice(0, down) : content;
  }
  const at = (name: 'up' | 'down') =>
    content.search(
      new RegExp(
        String.raw`(?:export\s+(?:async\s+)?function\s+${name}\b|(?:module\.)?exports\.${name}\s*=|\b(?:public\s+)?async\s+${name}\s*\(|^\s*${name}\s*[:(]|\b${name}\s*:\s*(?:async\s*)?(?:function\b|\())`,
        'm',
      ),
    );
  const down = at('down');
  if (down < 0) return content;
  const up = at('up');
  return up > down ? content.slice(up) : content.slice(0, down);
}

/** Comments out of the way, so a commented-out DROP is not a finding. */
function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*(--|\/\/).*$/gm, ' ')
    .replace(/\s--\s.*$/gm, ' ');
}

const RULES: { finding: string; test: (statement: string) => boolean }[] = [
  {
    finding: 'drops a table',
    test: (s) => /\bdrop\s+table\b/i.test(s) || /\bdropTable(IfExists)?\s*\(/.test(s),
  },
  {
    finding: 'drops a column',
    test: (s) =>
      /\bdrop\s+column\b/i.test(s) ||
      /\bdropColumns?\s*\(/.test(s) ||
      /\bremoveColumn\s*\(/.test(s) ||
      // MySQL: ALTER TABLE t DROP name (without COLUMN).
      /\balter\s+table\s[^;]*?\bdrop\s+(?:if\s+exists\s+)?(?!constraint\b|index\b|key\b|foreign\b|primary\b|default\b|not\b|check\b|unique\b|column\b|partition\b|trigger\b|identity\b|expression\b)[`"\w]/i.test(
        s,
      ),
  },
  {
    finding: 'drops a schema or database',
    test: (s) => /\bdrop\s+(schema|database)\b/i.test(s),
  },
  {
    finding: 'empties a table',
    test: (s) => /\btruncate\b/i.test(s),
  },
  {
    finding: 'deletes rows without a WHERE',
    test: (s) =>
      (/\bdelete\s+from\b/i.test(s) && !/\bwhere\b/i.test(s)) ||
      (/\.(del|delete)\s*\(\s*\)/.test(s) && !/\.where\w*\s*\(/.test(s)) ||
      /\bbulkDelete\s*\(/.test(s) ||
      /\bdeleteMany\s*\(\s*\{\s*\}\s*\)/.test(s),
  },
  {
    finding: 'updates every row (no WHERE)',
    test: (s) => /\bupdate\s+[\w."`[\]]+\s+set\b/i.test(s) && !/\bwhere\b/i.test(s),
  },
  {
    finding: "changes a column's type",
    test: (s) =>
      /\balter\s+column\s+[\w"`]+\s+(set\s+data\s+)?type\b/i.test(s) ||
      /\balter\s+table\s[^;]*?\b(modify|change)\s+(column\s+)?[`"\w]/i.test(s) ||
      /\bchangeColumn\s*\(/.test(s) ||
      /\.setDataType\s*\(/.test(s) ||
      /\.alter\s*\(\s*\)/.test(s),
  },
  {
    finding: 'renames a table or column',
    test: (s) =>
      /\brename\s+(column\b|to\b)/i.test(s) ||
      /\brename(Column|Table|To)\s*\(/.test(s) ||
      /\bsp_rename\b/i.test(s),
  },
  {
    finding: 'drops a collection or a field',
    test: (s) =>
      /\bdropCollection\s*\(/.test(s) || /\.drop\s*\(\s*\)/.test(s) || /\$unset\b/.test(s),
  },
];

/** The destructive steps in one migration file's content, each named once, in rule order. */
export function scanMigration(path: string, content: string): string[] {
  const up = upPart(path, content);
  if (!up) return [];
  // Statements: SQL ends them with ";", and so does most JavaScript.
  const statements = withoutComments(up).split(';');
  return RULES.filter((r) => statements.some((s) => r.test(s))).map((r) => r.finding);
}

const MAX_BYTES = 1024 * 1024;

/**
 * The risky migration changes in a checkout, against its last commit. In new work, editing
 * or deleting a migration that is already in the repository is risky too (it may have run).
 * In a revision the last commit has the pull request's own migrations, which may be changed;
 * there only steps that were not there before count.
 */
export async function migrationRisks(
  dir: string,
  home: string,
  options: { revision: boolean },
): Promise<{ touched: string[]; risks: MigrationRisk[] }> {
  const risks: MigrationRisk[] = [];
  const touched: string[] = [];
  for (const file of await changedSinceHead(dir, home)) {
    if (!isMigrationPath(file.path)) continue;
    touched.push(file.path);
    if (file.status === 'deleted') {
      if (!options.revision) {
        risks.push({
          path: file.path,
          findings: ["deletes a migration that's already in the repository"],
        });
      }
      continue;
    }
    const content = await readFile(join(dir, file.path), 'utf8').catch(() => null);
    if (content === null || content.length > MAX_BYTES) continue;
    const findings = scanMigration(file.path, content);
    if (file.status === 'modified') {
      if (!options.revision) {
        findings.unshift("edits a migration that's already in the repository");
      } else {
        const before = await fileAtHead(dir, home, file.path);
        const had = before ? new Set(scanMigration(file.path, before)) : new Set<string>();
        for (let i = findings.length - 1; i >= 0; i--)
          if (had.has(findings[i]!)) findings.splice(i, 1);
      }
    }
    if (findings.length > 0) risks.push({ path: file.path, findings });
  }
  return { touched, risks };
}

/** What the coding agent is told when the guard finds something, as a failed check's output. */
export function guardOutput(risks: MigrationRisk[]): string {
  return [
    'These migration changes could lose data or break the app while it runs:',
    ...risks.map((r) => `- ${r.path}: ${r.findings.join(', ')}`),
    '',
    'Only additive, backward-compatible migrations are allowed: add a new migration file (never edit or delete an existing one) that adds tables, nullable columns or indexes.',
    'To remove, rename or retype something, keep it in the database and make the code stop depending on it (or add the new column next to the old one), and say in your summary what can be removed later.',
    'Change the migrations so none of the above is left.',
  ].join('\n');
}
