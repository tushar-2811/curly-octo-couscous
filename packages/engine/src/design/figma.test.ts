import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { FigmaClient, figmaLinks, frameSpec, type FigmaNode } from './figma';
import { FIGMA_TOOL, serveFigmaMcp } from './mcp-server';

const settings: FigmaNode = {
  id: '1:2',
  name: 'Settings',
  type: 'FRAME',
  absoluteBoundingBox: { width: 1440, height: 900 },
  layoutMode: 'VERTICAL',
  itemSpacing: 16,
  paddingTop: 24,
  paddingRight: 32,
  paddingBottom: 24,
  paddingLeft: 32,
  fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
  children: [
    {
      id: '1:3',
      name: 'Title',
      type: 'TEXT',
      characters: 'Appearance',
      fills: [{ type: 'SOLID', color: { r: 0.067, g: 0.067, b: 0.067, a: 1 } }],
      style: { fontFamily: 'Inter', fontSize: 20, lineHeightPx: 28, fontWeight: 600 },
    },
    {
      id: '1:4',
      name: 'Toggle',
      type: 'INSTANCE',
      componentId: '9:1',
      cornerRadius: 12,
      absoluteBoundingBox: { width: 44, height: 24 },
      fills: [{ type: 'SOLID', color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 0.5 }],
    },
    { id: '1:5', name: 'Hidden', type: 'TEXT', visible: false, characters: 'secret' },
  ],
};

/** A fake Figma API: one account, one file with a page of two frames. */
function fakeFigma(token: string) {
  const calls: string[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://s3-alpha.figma.com/'))
      return new Response(new Uint8Array([137, 80, 78, 71]));
    if (new Headers(init?.headers).get('x-figma-token') !== token) {
      return json({ status: 403, err: 'Invalid token' }, 403);
    }
    const path = url.replace('https://api.figma.com/v1', '');
    if (path === '/me') return json({ id: 'u1', handle: 'Nova', email: 'nova@co.test' });
    if (path.startsWith('/files/LOCKEDFILE1234'))
      return json({ status: 403, err: 'Forbidden' }, 403);
    if (path.startsWith('/files/ABCDEFGHIJ1234/nodes?ids=1%3A2')) {
      return json({ name: 'App', nodes: { '1:2': { document: settings } } });
    }
    if (path === '/files/ABCDEFGHIJ1234?depth=2') {
      return json({
        name: 'App',
        document: {
          id: '0:0',
          name: 'Doc',
          type: 'DOCUMENT',
          children: [
            {
              id: '0:1',
              name: 'Page 1',
              type: 'CANVAS',
              children: [
                { id: '1:2', name: 'Settings', type: 'FRAME' },
                { id: '2:1', name: 'Note', type: 'TEXT' },
              ],
            },
          ],
        },
      });
    }
    if (path.startsWith('/images/ABCDEFGHIJ1234')) {
      return json({ images: { '1:2': 'https://s3-alpha.figma.com/render/1.png' } });
    }
    return json({ status: 404 }, 404);
  };
  return { calls, fetchImpl };
}

describe('Figma', () => {
  it('finds design links in text, with the frame they point at', () => {
    expect(
      figmaLinks(
        'Design: https://www.figma.com/design/ABCDEFGHIJ1234/App?node-id=1-2&t=x, old https://figma.com/file/ZYXWVUTSRQ9876/Old. Proto https://www.figma.com/proto/ABCDEFGHIJ1234/App?node-id=1-2 and a branch https://www.figma.com/design/ABCDEFGHIJ1234/branch/BRANCHKEY12345/App',
      ).map((l) => [l.fileKey, l.nodeId]),
    ).toEqual([
      ['ABCDEFGHIJ1234', '1:2'],
      ['ZYXWVUTSRQ9876', null],
      ['BRANCHKEY12345', null],
    ]);
    expect(figmaLinks('see https://www.figma.com/board/ABCDEFGHIJ1234/Brainstorm')).toEqual([]);
  });

  it('describes a frame as text: layout, spacing, colors, type and text, without hidden layers', () => {
    const spec = frameSpec(settings);
    expect(spec).toContain(
      '- FRAME "Settings", 1440x900, auto-layout vertical, gap 16, padding 24 32 24 32, fill #FFFFFF',
    );
    expect(spec).toContain(
      '  - TEXT "Title", color #111111, font Inter 20/28 600, text "Appearance"',
    );
    expect(spec).toContain(
      '  - INSTANCE "Toggle", 44x24, fill #00000080, radius 12, component 9:1',
    );
    expect(spec).not.toContain('secret');
  });

  it('reads a linked frame and its picture, or the top frames of a whole file', async () => {
    const f = fakeFigma('figd_ok');
    const client = new FigmaClient('figd_ok', { fetch: f.fetchImpl });
    expect(await client.me()).toEqual({ id: 'u1', name: 'Nova', email: 'nova@co.test' });
    const [frame] = await client.frames(
      figmaLinks('https://www.figma.com/design/ABCDEFGHIJ1234/App?node-id=1-2')[0]!,
      4,
    );
    expect(frame).toMatchObject({ fileName: 'App', name: 'Settings', nodeId: '1:2' });
    expect(frame!.spec).toContain('text "Appearance"');
    expect(frame!.image).toEqual(Buffer.from([137, 80, 78, 71]));
    const whole = await client.frames(
      figmaLinks('https://www.figma.com/file/ABCDEFGHIJ1234/App')[0]!,
      4,
    );
    expect(whole.map((x) => x.name)).toEqual(['Settings']);
    await expect(new FigmaClient('figd_bad', { fetch: f.fetchImpl }).me()).rejects.toMatchObject({
      code: 'auth',
    });
    await expect(
      client.frames(figmaLinks('https://www.figma.com/design/LOCKEDFILE1234/X?node-id=1-2')[0]!, 4),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('serves Figma to the coding agent over MCP: frames as text and pictures, failures as advice', async () => {
    const f = fakeFigma('figd_ok');
    const reader = new FigmaClient('figd_ok', { fetch: f.fetchImpl });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const logs: Record<string, unknown>[] = [];
    const served = serveFigmaMcp({
      reader,
      account: 'Nova Designs',
      stdin,
      stdout,
      log: (_m, d) => void logs.push(d ?? {}),
    });
    const out: Record<string, unknown>[] = [];
    stdout.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) out.push(JSON.parse(line));
    });
    const send = (msg: unknown) => stdin.write(`${JSON.stringify(msg)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: FIGMA_TOOL,
        arguments: { url: 'https://www.figma.com/design/ABCDEFGHIJ1234/App?node-id=1-2' },
      },
    });
    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: FIGMA_TOOL,
        arguments: { url: 'https://www.figma.com/design/LOCKEDFILE1234/X?node-id=1-2' },
      },
    });
    send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: FIGMA_TOOL, arguments: { url: 'nope' } },
    });
    stdin.end();
    await served;
    type Result = {
      protocolVersion?: string;
      tools: { name: string }[];
      isError?: boolean;
      content: { type: string; text?: string }[];
    };
    const byId = (id: number) => (out.find((m) => m.id === id) as { result: Result }).result;
    expect(byId(1)).toMatchObject({
      capabilities: { tools: {} },
      protocolVersion: '2025-06-18',
    });
    expect(out.some((m) => m.id === undefined)).toBe(false);
    expect(byId(2).tools.map((t) => t.name)).toEqual([FIGMA_TOOL]);
    // Read only: the agent's runtime may call it without anyone approving.
    expect(JSON.stringify(byId(2).tools[0])).toContain('"readOnlyHint":true');
    const design = byId(3);
    expect(design.isError).toBeUndefined();
    expect(design.content[0]!.text).toContain('Frame 1: "Settings" in "App"');
    expect(design.content[0]!.text).toContain('text "Appearance"');
    expect(design.content[1]).toEqual({
      type: 'image',
      data: Buffer.from([137, 80, 78, 71]).toString('base64'),
      mimeType: 'image/png',
    });
    expect(byId(4)).toMatchObject({ isError: true });
    expect(byId(4).content[0]!.text).toContain(
      'The Figma account (Nova Designs) cannot open this design. Ask for the file to be shared',
    );
    expect(byId(5).content[0]!.text).toContain('not a Figma design link');
    expect(logs).toContainEqual(expect.objectContaining({ tool: FIGMA_TOOL, ok: true, images: 1 }));
    // The token never leaves this process.
    expect(JSON.stringify(out)).not.toContain('figd_ok');
  });
});
