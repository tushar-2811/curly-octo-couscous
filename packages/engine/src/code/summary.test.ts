import { describe, expect, it } from 'vitest';
import { cleanSummary, workPrompt } from './work';

describe('the summary people read', () => {
  it('keeps the code change and drops what the agent says about its sandbox', () => {
    // What Codex wrote for PF-7689, whose pull request was opened and checks passed.
    const said =
      'Removed the waitlist removal FAQ from the bundled config and filtered it from web and mobile responses when a hosted config still contains it. Added a check for the bundled FAQ list. I did not run lint, typecheck, or tests because the instructions prohibit running them; I could not raise a PR because network access and git operations are not available.';
    expect(cleanSummary(said)).toBe(
      'Removed the waitlist removal FAQ from the bundled config and filtered it from web and mobile responses when a hosted config still contains it. Added a check for the bundled FAQ list.',
    );
    expect(
      cleanSummary(
        '- Added the footer link\n- Updated the about page test\n- Tests were not run in my sandbox.\n\nNote: I was unable to run the build.',
      ),
    ).toBe('- Added the footer link\n- Updated the about page test');
    // Ordinary sentences about tests stay.
    expect(cleanSummary('Added tests for the empty state. Updated the lint config comment.')).toBe(
      'Added tests for the empty state. Updated the lint config comment.',
    );
  });

  it('tells the agent the summary is only about the code', () => {
    const prompt = workPrompt({
      employee: 'Nova',
      repo: 'acme/web',
      base: 'main',
      ticket: {
        key: 'PF-1',
        url: '',
        type: null,
        summary: 'x',
        status: null,
        statusCategory: null,
        assignee: null,
        reporter: null,
        commenters: [],
        priority: null,
        created: null,
        updated: null,
        due: null,
        labels: [],
        parent: null,
        sprint: null,
        description: '',
        comments: [],
      },
      request: 'do it',
      build: {
        image: 'node:20',
        install: 'npm ci',
        checks: [],
        source: 'detected',
        notes: [],
        services: [],
        serviceVars: {},
      },
    });
    expect(prompt).toContain('describe only the code change');
  });
});
