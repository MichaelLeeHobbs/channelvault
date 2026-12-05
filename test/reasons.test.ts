import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { reasonGuide } from '../src/agents.js';
import { MCP_REASONS, mcpFix, REASONS, type ToolErrorCode } from '../src/reasons.js';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const GUIDE = fileURLToPath(new URL('../docs/agents.md', import.meta.url));

/** Callee name -> index of the argument holding the reason code. */
const REASON_ARG: Record<string, number> = { fail: 1, problem: 1, refuse: 1, ReasonError: 1, CliError: 1, ChannelNameError: 1, ToolError: 0 };

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

function literals(node: ts.Node, out: string[] = []): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
  node.forEachChild(child => void literals(child, out));
  return out;
}

/** Every string literal written where a reason code goes, by callee kind. */
function thrownCodes(): { cli: Set<string>; mcp: Set<string> } {
  const cli = new Set<string>(), mcp = new Set<string>();
  for (const file of sourceFiles(SRC)) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression) && Object.hasOwn(REASON_ARG, node.expression.text)) {
        const arg = node.arguments?.[REASON_ARG[node.expression.text]!];
        if (arg) for (const code of literals(arg)) (node.expression.text === 'ToolError' ? mcp : cli).add(code);
      }
      node.forEachChild(visit);
    };
    visit(source);
  }
  return { cli, mcp };
}

describe('reason codes', () => {
  const { cli, mcp } = thrownCodes();

  it('finds the codes it scans for (the scan itself still works)', () => {
    expect(cli.size).toBeGreaterThan(40);
    expect(mcp).toContain('dir-outside-root');
  });

  it('has a table row for every code the source throws', () => {
    expect([...cli].filter(c => !Object.hasOwn(REASONS, c))).toEqual([]);
    expect([...mcp].filter(c => !Object.hasOwn(REASONS, c) && !Object.hasOwn(MCP_REASONS, c))).toEqual([]);
  });

  it('has no row for a code nothing throws (tls-pin-mismatch also comes from the client\'s error code)', () => {
    const thrown = new Set([...cli, ...mcp]);
    expect(Object.keys(REASONS).filter(c => !thrown.has(c))).toEqual([]);
    expect(Object.keys(MCP_REASONS).filter(c => !thrown.has(c))).toEqual([]);
  });

  it('keeps the CLI and MCP codes apart, so an MCP code can never shadow a CLI one', () => {
    expect(Object.keys(MCP_REASONS).filter(c => Object.hasOwn(REASONS, c))).toEqual([]);
  });

  it('tells MCP callers what to do in tool terms: no fix they are shown names a CLI flag', () => {
    // No MCP tool runs init-* or a pull with --commit, which raise these.
    const cliOnly = new Set(['file-exists', 'not-a-repo']);
    const codes = [...Object.keys(REASONS), ...Object.keys(MCP_REASONS)] as ToolErrorCode[];
    expect(codes.filter(c => !cliOnly.has(c) && /--[a-z]/.test(mcpFix(c)))).toEqual([]);
  });

  it('docs/agents.md shows the tables as src/reasons.ts defines them (run `pnpm docs:reasons` to update them)', () => {
    const guide = readFileSync(GUIDE, 'utf8');
    expect(guide).toBe(reasonGuide(guide));
  });
});
