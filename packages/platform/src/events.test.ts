import { describe, expect, it } from 'vitest';
import { cleanProperties, eventFromAudit, pseudonym } from './events';

const ctx = {
  orgId: '01a208a8-435d-7b29-b716-c8309ab58232',
  actorMemberId: '01a20936-6c8b-7563-b694-000000000001',
  requestId: 'req-1',
};
const employee = '01a20936-6c8b-7563-b694-8e67bbfb76b2';

describe('cleanProperties', () => {
  it('drops personal data, whatever the caller passes', () => {
    expect(
      cleanProperties({
        email: 'a@b.co',
        display_name: 'Nova',
        account_email: 'x',
        body: 'hello',
        source: 'someone@example.com',
        role_key: 'frontend_engineer',
        ok: true,
        n: 3,
        missing: undefined,
        nothing: null,
        bad: Number.NaN,
      }),
    ).toEqual({ role_key: 'frontend_engineer', ok: true, n: 3 });
  });

  it('keeps to GA limits: key format, 100-character values, 20 parameters', () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(cleanProperties(many))).toHaveLength(20);
    expect(cleanProperties({ 'Team Size': 'x'.repeat(150) })).toEqual({
      team_size: 'x'.repeat(100),
    });
    expect(cleanProperties({ '9lives': 1 })).toEqual({});
  });
});

describe('eventFromAudit', () => {
  it('turns a hire into employee_hired about the new employee, without its name', () => {
    expect(
      eventFromAudit(ctx, {
        action: 'member.hired',
        resourceType: 'member',
        resourceId: employee,
        details: { type: 'ai', role_key: 'frontend_engineer', display_name: 'Nova' },
      }),
    ).toEqual({
      name: 'employee_hired',
      source: 'web',
      orgId: ctx.orgId,
      memberId: ctx.actorMemberId,
      employeeId: employee,
      properties: { role_key: 'frontend_engineer' },
    });
  });

  it('credits work the AI employee did to the employee, not a person', () => {
    expect(
      eventFromAudit(
        { ...ctx, actorMemberId: employee },
        {
          action: 'code.asked',
          resourceType: 'member',
          resourceId: employee,
          details: { agent: 'codex', files: ['a', 'b'] },
        },
      ),
    ).toMatchObject({
      name: 'code_question_answered',
      source: 'worker',
      memberId: null,
      employeeId: employee,
      properties: { agent: 'codex', files: 2 },
    });
  });

  it('ignores failures, AI members added as members, and changes that are not funnel steps', () => {
    expect(
      eventFromAudit(ctx, { action: 'tool.connected', resourceType: 'member', outcome: 'failure' }),
    ).toBeNull();
    expect(
      eventFromAudit(ctx, {
        action: 'member.added',
        resourceType: 'member',
        details: { type: 'ai' },
      }),
    ).toBeNull();
    expect(eventFromAudit(ctx, { action: 'message.declined', resourceType: 'message' })).toBeNull();
    expect(
      eventFromAudit(ctx, {
        action: 'member.added',
        resourceType: 'member',
        details: { type: 'human', role: 'admin', email: 'a@b.co' },
      }),
    ).toMatchObject({ name: 'person_added', properties: { role: 'admin', member_type: 'human' } });
  });
});

describe('pseudonym', () => {
  it('is stable, case-insensitive and not the value', () => {
    expect(pseudonym('A@B.co ')).toBe(pseudonym('a@b.co'));
    expect(pseudonym('a@b.co')).not.toContain('a@b');
  });
});
