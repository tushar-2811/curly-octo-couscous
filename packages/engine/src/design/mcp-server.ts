import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { FigmaError, figmaLinks, type DesignReader } from './figma';

/**
 * Figma for the coding agent, as an MCP server over stdio (newline-delimited JSON-RPC). The
 * agent decides itself whether the work needs a design and calls `figma_get_design` with a
 * Figma link; the server reads the frames with the employee's own token (FIGMA_TOKEN, given
 * to this process only) and returns each frame as text plus a picture. Read only.
 */

export const FIGMA_TOOL = 'figma_get_design';
const PROTOCOL = '2025-06-18';
const MAX_FRAMES = 4;
/** Pictures larger than this are left out (the text spec still comes). */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const TOOLS = [
  {
    name: FIGMA_TOOL,
    description:
      'Read a Figma design: give a Figma link (figma.com/design/…, /file/… or /proto/…; a link to a frame has node-id). Returns each frame (at most 4) as text — layers with sizes, auto-layout, spacing, colors, fonts and text — and a picture of it. Use it when the work needs the design.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'The Figma link.' } },
      required: ['url'],
      additionalProperties: false,
    },
    // It only reads, from Figma alone: the agent's runtime may call it without asking.
    annotations: {
      title: 'Read a Figma design',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** Answer one tool call. Failures come back as text the agent can act on (ask, or go on). */
export async function callFigmaTool(
  reader: DesignReader,
  account: string,
  name: string,
  args: unknown,
): Promise<{ content: Content[]; isError?: boolean }> {
  const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
  if (name !== FIGMA_TOOL) return fail(`Unknown tool ${name}`);
  const url =
    typeof (args as { url?: unknown })?.url === 'string' ? (args as { url: string }).url : '';
  const link = figmaLinks(url)[0];
  if (!link) {
    return fail(
      'That is not a Figma design link. Use a link like https://www.figma.com/design/<file>/<name>?node-id=1-2.',
    );
  }
  try {
    const frames = await reader.frames(link, MAX_FRAMES);
    if (frames.length === 0) {
      return fail(
        'The link has no frames to read. Ask for a link to the frame to build (in Figma: right-click the frame, Copy link to selection).',
      );
    }
    const content: Content[] = [];
    for (const [i, f] of frames.entries()) {
      content.push({
        type: 'text',
        text: `Frame ${i + 1}: "${f.name}" in "${f.fileName}" (${f.link.url})${f.image ? '; its picture follows' : '; no picture'}\n${f.spec}`,
      });
      if (f.image && f.image.length <= MAX_IMAGE_BYTES) {
        content.push({ type: 'image', data: f.image.toString('base64'), mimeType: 'image/png' });
      }
    }
    return { content };
  } catch (err) {
    const code = err instanceof FigmaError ? err.code : 'unavailable';
    return fail(
      code === 'forbidden' || code === 'not_found'
        ? `The Figma account (${account}) cannot open this design. Ask for the file to be shared with that account, or for a link you can open. Do not guess the design.`
        : code === 'auth'
          ? 'Figma did not accept the token: Figma needs to be reconnected for this employee. Say so in your question.'
          : 'Figma could not be reached just now. Try once more; if it still fails, say so in your question.',
    );
  }
}

/** Serve MCP on the given streams until the input ends. */
export async function serveFigmaMcp(input: {
  reader: DesignReader;
  /** The Figma account's name, for messages. */
  account: string;
  stdin: Readable;
  stdout: Writable;
  /** Diagnostics (never stdout, which carries the protocol). */
  log?: (message: string, details?: Record<string, unknown>) => void;
}): Promise<void> {
  const send = (msg: unknown) => input.stdout.write(`${JSON.stringify(msg)}\n`);
  const lines = createInterface({ input: input.stdin, crlfDelay: Infinity });
  const pending: Promise<void>[] = [];
  for await (const line of lines) {
    if (!line.trim()) continue;
    let msg: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    const { id, method, params } = msg;
    // Notifications (no id) need no answer.
    if (id === undefined || id === null) continue;
    const reply = (result: unknown) => send({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize':
        reply({
          protocolVersion:
            typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: 'aiw-figma', version: '1.0.0' },
        });
        break;
      case 'ping':
        reply({});
        break;
      case 'tools/list':
        reply({ tools: TOOLS });
        break;
      case 'tools/call': {
        const started = Date.now();
        const name = String(params?.name ?? '');
        pending.push(
          callFigmaTool(input.reader, input.account, name, params?.arguments).then((r) => {
            input.log?.('figma tool called', {
              tool: name,
              ok: !r.isError,
              ms: Date.now() - started,
              images: r.content.filter((c) => c.type === 'image').length,
            });
            reply(r);
          }),
        );
        break;
      }
      default:
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } });
    }
  }
  await Promise.all(pending);
}
