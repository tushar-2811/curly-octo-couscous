import { describe, expect, it } from 'vitest';
import { detectStack, outsideSpecialty } from './stack';

const pkg = (deps: Record<string, string>, extra: object = {}) =>
  JSON.stringify({ dependencies: deps, ...extra });

describe('working out the kind of project', () => {
  it('names web frontends by their framework and tooling', () => {
    expect(
      detectStack({ files: ['package.json'], packageJson: pkg({ next: '15', react: '19' }) }),
    ).toEqual({ key: 'nextjs', label: 'Next.js', family: 'web_frontend' });
    expect(
      detectStack({
        files: ['package.json'],
        packageJson: JSON.stringify({
          dependencies: { react: '18' },
          devDependencies: { vite: '5' },
        }),
      }),
    ).toEqual({ key: 'react', label: 'React (Vite)', family: 'web_frontend' });
    expect(
      detectStack({ files: [], packageJson: pkg({ react: '18', 'react-scripts': '5' }) }).label,
    ).toBe('React (Create React App)');
    expect(detectStack({ files: [], packageJson: pkg({ '@angular/core': '17' }) }).key).toBe(
      'angular',
    );
    expect(detectStack({ files: [], packageJson: pkg({ nuxt: '3', vue: '3' }) }).key).toBe('nuxt');
    expect(
      detectStack({ files: [], packageJson: pkg({ '@sveltejs/kit': '2', svelte: '4' }) }).key,
    ).toBe('sveltekit');
    expect(detectStack({ files: [], packageJson: pkg({ '@remix-run/react': '2' }) }).key).toBe(
      'remix',
    );
  });

  it('tells mobile, backend and other projects apart', () => {
    expect(
      detectStack({ files: ['pubspec.yaml', 'lib', 'android', 'ios'], packageJson: null }),
    ).toEqual({
      key: 'flutter',
      label: 'Flutter',
      family: 'mobile',
    });
    expect(
      detectStack({ files: [], packageJson: pkg({ 'react-native': '0.74', react: '18' }) }).family,
    ).toBe('mobile');
    expect(detectStack({ files: [], packageJson: pkg({ express: '4' }) })).toMatchObject({
      key: 'node_backend',
      family: 'backend',
    });
    expect(detectStack({ files: ['pom.xml', 'src'], packageJson: null }).label).toBe(
      'Java (Maven)',
    );
    expect(detectStack({ files: ['go.mod'], packageJson: null }).family).toBe('backend');
    expect(
      detectStack({
        files: ['package.json', 'pnpm-workspace.yaml'],
        packageJson: pkg({}, { private: true }),
      }).key,
    ).toBe('js_monorepo');
    expect(detectStack({ files: ['README.md'], packageJson: null }).key).toBe('unknown');
    expect(detectStack({ files: ['package.json'], packageJson: '{not json' }).key).toBe('node');
  });

  it('keeps an employee to its specialty', () => {
    const frontend = { label: 'web frontends', stacks: ['nextjs', 'react'] };
    expect(
      outsideSpecialty({ key: 'nextjs', label: 'Next.js', family: 'web_frontend' }, frontend),
    ).toBeNull();
    expect(outsideSpecialty({ key: 'flutter', label: 'Flutter', family: 'mobile' }, frontend)).toBe(
      "Flutter is outside this employee's specialty (web frontends)",
    );
    expect(
      outsideSpecialty({ key: 'flutter', label: 'Flutter', family: 'mobile' }, null),
    ).toBeNull();
    expect(
      outsideSpecialty(
        { key: 'unknown', label: 'Unknown project type', family: 'other' },
        frontend,
      ),
    ).toBeNull();
  });
});
