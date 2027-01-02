import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

/**
 * The name people read is CRIMFIG. Stops the old spellings coming back in emails, messages and ads.
 * Comments, log lines and code names such as CrimfigLogger are not checked.
 */
const root = path.resolve(__dirname, '../../..');
const FOLDERS = ['auth/src', 'audit/src', 'api/ads-api/src', 'api/billing-api/src', 'shared/src'];
/** Code names and the X-CrimFig-... headers keep their spelling. So does the address line our website checker sends. */
const OLD_NAME = /(?<![\w@]|X-)Crim[Ff]ig(?!\w|-Verification-Bot)/g;
/** Saved in the database or at Paystack, or already in someone's authenticator app. */
const KEPT = ['CrimFig Publisher', 'CrimFig Central Identity', 'First-party CrimFig ecosystem application', 'CrimFig Withdrawal', 'CrimFig card return', 'CrimFig card return '];

function oldNames(name: string, source: string): number[] {
  const find = (start: number, end: number) => [...source.slice(start, end).matchAll(OLD_NAME)].map(match => start + match.index!);
  if (!name.endsWith('.ts')) return find(0, source.length);
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true), found: number[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && /(^|\.)logger\.\w+$/.test(node.expression.getText(file))) return;
    if (ts.isPropertyAssignment(node) && node.name.getText(file) === 'issuer') return;
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && !KEPT.includes(node.text)) found.push(...find(node.getStart(file), node.end));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('the name CRIMFIG', () => {
  it('finds the old spellings and leaves code names alone', () => {
    expect(oldNames('a.ts', "const a = 'Welcome to CrimFig!', b = `Crimfig ${a} CrimFig`;")).toHaveLength(3);
    expect(oldNames('a.ts', "// CrimFig\nnew CrimfigLogger('X-CrimFig-Time'); this.logger.warn('CrimFig rate'); uri({ issuer: 'CrimFig' });")).toHaveLength(0);
  });

  it('is used in everything people read', () => {
    const files = execFileSync('git', ['ls-files', '-z', '--', ...FOLDERS], { cwd: root, encoding: 'utf8' }).split('\0')
      .filter(file => /\.(ts|json)$/.test(file) && !file.endsWith('.d.ts'));
    expect(files.length).toBeGreaterThan(100);
    const wrong = files.flatMap(file => {
      const source = readFileSync(path.join(root, file), 'utf8');
      return oldNames(file, source).map(at => `${file}:${source.slice(0, at).split('\n').length}`);
    });
    expect(wrong).toEqual([]);
  });
});
