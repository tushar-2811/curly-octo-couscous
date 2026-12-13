/**
 * The Figma MCP server the coding agent starts during ticket work (one per session). It gets
 * the employee's Figma token in FIGMA_TOKEN, given to this process only; stdout carries the
 * protocol, so diagnostics go to stderr.
 */
import { FigmaClient, serveFigmaMcp } from '@aiw/engine';

const token = process.env.FIGMA_TOKEN;
const log = (message: string, details: Record<string, unknown> = {}) =>
  process.stderr.write(`${JSON.stringify({ service: 'figma-mcp', message, ...details })}\n`);

if (!token) {
  log('FIGMA_TOKEN is not set; not starting');
  process.exit(1);
}

await serveFigmaMcp({
  reader: new FigmaClient(token),
  account: process.env.FIGMA_ACCOUNT || 'its Figma account',
  stdin: process.stdin,
  stdout: process.stdout,
  log,
});
