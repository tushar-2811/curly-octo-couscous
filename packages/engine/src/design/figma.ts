/**
 * Figma as the design tool of frontend AI employees, with the employee's own personal access
 * token (scopes: current_user:read, file_content:read). It reads the frames a ticket or a
 * colleague links to: a compact spec of each frame (layout, sizes, spacing, colors, type,
 * text) and a rendered picture, for the coding agent to build from.
 * https://developers.figma.com/docs/rest-api/
 */

const API = 'https://api.figma.com/v1';

export type FigmaErrorCode =
  'auth' | 'forbidden' | 'not_found' | 'rate_limited' | 'timeout' | 'unavailable' | 'bad_request';

export class FigmaError extends Error {
  readonly retryable: boolean;
  constructor(
    public readonly code: FigmaErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'FigmaError';
    this.retryable = code === 'rate_limited' || code === 'timeout' || code === 'unavailable';
  }
}

export interface FigmaAccount {
  id: string;
  name: string;
  email: string | null;
}

/** A link to a Figma design: the file, and the frame when the link points at one. */
export interface FigmaLink {
  url: string;
  fileKey: string;
  /** API form, "1:2"; null for the whole file. */
  nodeId: string | null;
}

export interface DesignFrame {
  link: FigmaLink;
  fileName: string;
  nodeId: string;
  name: string;
  /** The frame as text: layout, sizes, spacing, colors, type and text, indented by nesting. */
  spec: string;
  /** The rendered frame (PNG), when Figma could render it. */
  image: Buffer | null;
}

/** What frontend work needs from Figma (tests pass a fake). */
export interface DesignReader {
  me(): Promise<FigmaAccount>;
  frames(link: FigmaLink, max: number): Promise<DesignFrame[]>;
}

const LINK =
  /https?:\/\/(?:www\.)?figma\.com\/(?:file|design|proto)\/([A-Za-z0-9]{10,64})(?:\/branch\/([A-Za-z0-9]{10,64}))?[^\s<>)"'\]]*/g;

/** Figma design links in text (files, designs and prototypes; a branch is read as its own file). */
export function figmaLinks(text: string): FigmaLink[] {
  const out: FigmaLink[] = [];
  for (const m of text.matchAll(LINK)) {
    const url = m[0].replace(/[.,;:]+$/, '');
    let nodeId: string | null = null;
    try {
      const raw = new URL(url).searchParams.get('node-id');
      // Links write "1-2"; the API wants "1:2".
      if (raw && /^\d+[-:]\d+$/.test(raw)) nodeId = raw.replace('-', ':');
    } catch {
      // Not a full URL: the whole file.
    }
    const fileKey = m[2] ?? m[1]!;
    if (!out.some((l) => l.fileKey === fileKey && l.nodeId === nodeId)) {
      out.push({ url, fileKey, nodeId });
    }
  }
  return out;
}

export class FigmaClient implements DesignReader {
  constructor(
    private readonly token: string,
    private readonly options: { timeoutMs?: number; fetch?: typeof fetch } = {},
  ) {}

  async me(): Promise<FigmaAccount> {
    const u = await this.json<{ id: string; handle?: string; email?: string }>('/me');
    if (!u?.id) throw new FigmaError('auth', 'Figma did not return the account for this token');
    return { id: u.id, name: u.handle ?? u.email ?? 'Figma account', email: u.email ?? null };
  }

  /**
   * The frames a link points at: the frame itself, or for a link to a whole file the top
   * frames of its first page. At most `max`.
   */
  async frames(link: FigmaLink, max: number): Promise<DesignFrame[]> {
    let fileName = '';
    let nodes: FigmaNode[];
    if (link.nodeId) {
      const r = await this.json<{
        name?: string;
        nodes?: Record<string, { document?: FigmaNode } | null>;
      }>(`/files/${link.fileKey}/nodes?ids=${encodeURIComponent(link.nodeId)}`);
      if (!r) throw new FigmaError('not_found', 'Figma has no such file');
      fileName = r.name ?? '';
      const doc = r.nodes?.[link.nodeId]?.document;
      if (!doc) throw new FigmaError('not_found', `The file has no frame ${link.nodeId}`);
      // A section or page: the frames in it.
      nodes =
        doc.type === 'CANVAS' || doc.type === 'SECTION'
          ? (doc.children ?? []).filter(isFrame)
          : [doc];
    } else {
      const r = await this.json<{ name?: string; document?: FigmaNode }>(
        `/files/${link.fileKey}?depth=2`,
      );
      if (!r?.document) throw new FigmaError('not_found', 'Figma has no such file');
      fileName = r.name ?? '';
      const page = r.document.children?.[0];
      const ids = (page?.children ?? [])
        .filter(isFrame)
        .slice(0, max)
        .map((n) => n.id);
      if (ids.length === 0) return [];
      const full = await this.json<{ nodes?: Record<string, { document?: FigmaNode } | null> }>(
        `/files/${link.fileKey}/nodes?ids=${encodeURIComponent(ids.join(','))}`,
      );
      nodes = ids.map((id) => full?.nodes?.[id]?.document).filter((n): n is FigmaNode => !!n);
    }
    nodes = nodes.slice(0, max);
    const images = await this.render(
      link.fileKey,
      nodes.map((n) => n.id),
    ).catch(() => ({}) as Record<string, Buffer>);
    return nodes.map((n) => ({
      link,
      fileName,
      nodeId: n.id,
      name: n.name,
      spec: frameSpec(n),
      image: images[n.id] ?? null,
    }));
  }

  /** Rendered PNGs of nodes, by id (a node Figma could not render is left out). */
  private async render(fileKey: string, ids: string[]): Promise<Record<string, Buffer>> {
    if (ids.length === 0) return {};
    const r = await this.json<{ images?: Record<string, string | null> }>(
      `/images/${fileKey}?ids=${encodeURIComponent(ids.join(','))}&format=png&scale=1`,
    );
    const out: Record<string, Buffer> = {};
    for (const [id, url] of Object.entries(r?.images ?? {})) {
      if (!url || !/^https:\/\/[^/]*(figma\.com|amazonaws\.com|figmausercontent\.com)\//.test(url))
        continue;
      const res = await (this.options.fetch ?? fetch)(url, {
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      }).catch(() => null);
      if (!res?.ok) continue;
      const bytes = Buffer.from(await res.arrayBuffer());
      // Pictures over 8 MB are not worth sending to the coding agent.
      if (bytes.length > 0 && bytes.length <= 8 * 1024 * 1024) out[id] = bytes;
    }
    return out;
  }

  /** Null on 404. */
  private async json<T>(path: string): Promise<T | null> {
    let res: Response;
    try {
      res = await (this.options.fetch ?? fetch)(`${API}${path}`, {
        headers: { 'x-figma-token': this.token, accept: 'application/json' },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new FigmaError('timeout', 'Figma did not answer in time');
      }
      throw new FigmaError('unavailable', 'Could not reach Figma');
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      const s = res.status;
      if (s === 401)
        throw new FigmaError(
          'auth',
          'Figma did not accept this token (expired, revoked or mistyped)',
          s,
        );
      if (s === 403) {
        throw new FigmaError(
          /invalid token|token expired/i.test(detail) ? 'auth' : 'forbidden',
          /invalid token|token expired/i.test(detail)
            ? 'Figma did not accept this token (expired, revoked or mistyped)'
            : 'The Figma account cannot open this file (share it with the account, or give the token the file_content:read scope)',
          s,
        );
      }
      if (s === 429) throw new FigmaError('rate_limited', 'Figma rate limit reached', s);
      if (s >= 500) throw new FigmaError('unavailable', `Figma error ${s}`, s);
      throw new FigmaError('bad_request', `Figma rejected the request: ${detail}`, s);
    }
    return (await res.json()) as T;
  }
}

// ── Frames as text ──────────────────────────────────────────────────────────────────

interface FigmaPaint {
  type: string;
  visible?: boolean;
  opacity?: number;
  color?: { r: number; g: number; b: number; a: number };
}

export interface FigmaNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  children?: FigmaNode[];
  characters?: string;
  absoluteBoundingBox?: { width: number; height: number } | null;
  layoutMode?: 'NONE' | 'HORIZONTAL' | 'VERTICAL' | 'GRID';
  itemSpacing?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  layoutSizingHorizontal?: string;
  layoutSizingVertical?: string;
  cornerRadius?: number;
  fills?: FigmaPaint[];
  strokes?: FigmaPaint[];
  strokeWeight?: number;
  opacity?: number;
  effects?: { type: string; visible?: boolean; radius?: number }[];
  style?: {
    fontFamily?: string;
    fontWeight?: number;
    fontSize?: number;
    lineHeightPx?: number;
    letterSpacing?: number;
    textAlignHorizontal?: string;
    textCase?: string;
  };
  componentId?: string;
}

const FRAMES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE', 'GROUP', 'SECTION']);
const isFrame = (n: FigmaNode) => FRAMES.has(n.type) && n.visible !== false;

const MAX_LINES = 400;
const MAX_DEPTH = 8;

const hex = (c: { r: number; g: number; b: number; a: number }, opacity = 1) => {
  const h = (v: number) =>
    Math.round(v * 255)
      .toString(16)
      .padStart(2, '0');
  const a = c.a * opacity;
  return `#${h(c.r)}${h(c.g)}${h(c.b)}${a < 0.999 ? h(a) : ''}`.toUpperCase();
};

const paint = (p?: FigmaPaint[]) => {
  const solid = (p ?? []).find((x) => x.visible !== false && x.type === 'SOLID' && x.color);
  if (solid) return hex(solid.color!, solid.opacity ?? 1);
  const other = (p ?? []).find((x) => x.visible !== false);
  return other ? other.type.toLowerCase().replace(/_/g, '-') : null;
};

const round = (v: number) => Math.round(v * 10) / 10;

function describe(n: FigmaNode): string {
  const parts: string[] = [`${n.type} "${n.name.slice(0, 80)}"`];
  const box = n.absoluteBoundingBox;
  if (box) parts.push(`${round(box.width)}x${round(box.height)}`);
  if (n.layoutMode && n.layoutMode !== 'NONE') {
    const pad = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map((v) => v ?? 0);
    parts.push(
      `auto-layout ${n.layoutMode.toLowerCase()}`,
      `gap ${n.itemSpacing ?? 0}`,
      ...(pad.some(Boolean) ? [`padding ${pad.join(' ')}`] : []),
      ...(n.primaryAxisAlignItems ? [`justify ${n.primaryAxisAlignItems.toLowerCase()}`] : []),
      ...(n.counterAxisAlignItems ? [`align ${n.counterAxisAlignItems.toLowerCase()}`] : []),
    );
  }
  if (n.layoutSizingHorizontal && n.layoutSizingHorizontal !== 'FIXED') {
    parts.push(`width ${n.layoutSizingHorizontal.toLowerCase()}`);
  }
  if (n.layoutSizingVertical && n.layoutSizingVertical !== 'FIXED') {
    parts.push(`height ${n.layoutSizingVertical.toLowerCase()}`);
  }
  const fill = paint(n.fills);
  if (fill) parts.push(n.type === 'TEXT' ? `color ${fill}` : `fill ${fill}`);
  const stroke = paint(n.strokes);
  if (stroke) parts.push(`border ${n.strokeWeight ?? 1}px ${stroke}`);
  if (n.cornerRadius) parts.push(`radius ${n.cornerRadius}`);
  if (n.opacity !== undefined && n.opacity < 1) parts.push(`opacity ${round(n.opacity)}`);
  const shadow = n.effects?.find((e) => e.visible !== false && /SHADOW/.test(e.type));
  if (shadow) parts.push(`${shadow.type.toLowerCase().replace(/_/g, '-')} ${shadow.radius ?? 0}`);
  if (n.type === 'TEXT') {
    const s = n.style ?? {};
    parts.push(
      `font ${s.fontFamily ?? '?'} ${s.fontSize ?? '?'}${s.lineHeightPx ? `/${round(s.lineHeightPx)}` : ''} ${s.fontWeight ?? ''}`.trim(),
    );
    if (s.letterSpacing) parts.push(`letter-spacing ${round(s.letterSpacing)}`);
    if (s.textAlignHorizontal && s.textAlignHorizontal !== 'LEFT') {
      parts.push(`text-align ${s.textAlignHorizontal.toLowerCase()}`);
    }
    if (s.textCase && s.textCase !== 'ORIGINAL') parts.push(s.textCase.toLowerCase());
    parts.push(`text "${(n.characters ?? '').replace(/\s+/g, ' ').slice(0, 200)}"`);
  }
  if (n.type === 'INSTANCE' && n.componentId) parts.push(`component ${n.componentId}`);
  return parts.join(', ');
}

/** A frame as indented text, hidden layers left out, at most a few hundred lines. */
export function frameSpec(root: FigmaNode): string {
  const lines: string[] = [];
  const walk = (n: FigmaNode, depth: number) => {
    if (n.visible === false || lines.length >= MAX_LINES) return;
    lines.push(`${'  '.repeat(depth)}- ${describe(n)}`);
    if (depth >= MAX_DEPTH) return;
    for (const c of n.children ?? []) walk(c, depth + 1);
  };
  walk(root, 0);
  if (lines.length >= MAX_LINES) lines.push('  … (more layers left out)');
  return lines.join('\n');
}
