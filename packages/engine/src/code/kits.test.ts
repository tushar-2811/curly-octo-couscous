import { describe, expect, it } from 'vitest';
import { roleKit } from './kits';

describe('role kits', () => {
  it('gives a frontend designs and pages, and screenshots as evidence', () => {
    const kit = roleKit('frontend_engineer');
    expect(kit.evidence).toBe('screenshots');
    const rules = kit.rules({ figma: true }).join('\n');
    expect(rules).toContain('read Figma');
    expect(rules).toContain('In pages, name up to 4 paths');
    expect(rules).toContain('Leave api as []');
  });

  it('gives a backend tests and API changes, and a report as evidence', () => {
    const kit = roleKit('backend_engineer');
    expect(kit.evidence).toBe('report');
    const rules = kit.rules({ figma: true }).join('\n');
    expect(rules).toContain('Tests are the proof');
    expect(rules).toContain('Never make up an example');
    expect(rules).toContain('Leave pages as []');
    expect(rules).not.toContain('Figma');
  });

  it('treats an unknown role like a frontend, as before', () => {
    expect(roleKit('astronaut').rules({ figma: false })).toEqual(
      roleKit('frontend_engineer').rules({ figma: false }),
    );
    expect(roleKit(null).evidence).toBe('screenshots');
  });
});
