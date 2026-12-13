/**
 * What kind of project a repository is, from its top-level files and package.json. Used to
 * label repositories when they are picked, and to keep each AI employee to its specialty
 * (a frontend engineer works on web frontends only). Cheap: it reads what a code host API
 * can return without cloning.
 */

export type StackFamily = 'web_frontend' | 'mobile' | 'backend' | 'other';

export interface Stack {
  /** "nextjs", "react", "vue", "flutter", "java"… */
  key: string;
  /** For people: "Next.js", "React (Vite)", "Flutter". */
  label: string;
  family: StackFamily;
}

/** Frameworks by the package that marks them, most specific first. */
const WEB: { dep: string | RegExp; key: string; label: string }[] = [
  { dep: 'next', key: 'nextjs', label: 'Next.js' },
  { dep: 'nuxt', key: 'nuxt', label: 'Nuxt' },
  { dep: /^@remix-run\//, key: 'remix', label: 'Remix' },
  { dep: '@sveltejs/kit', key: 'sveltekit', label: 'SvelteKit' },
  { dep: 'astro', key: 'astro', label: 'Astro' },
  { dep: 'gatsby', key: 'gatsby', label: 'Gatsby' },
  { dep: '@angular/core', key: 'angular', label: 'Angular' },
  { dep: 'svelte', key: 'svelte', label: 'Svelte' },
  { dep: 'vue', key: 'vue', label: 'Vue' },
  { dep: 'solid-js', key: 'solid', label: 'Solid' },
  { dep: 'preact', key: 'preact', label: 'Preact' },
  { dep: 'react', key: 'react', label: 'React' },
];

/** Stacks that are web frontends (their pages can be screenshotted). */
export const WEB_FRONTEND_STACKS: ReadonlySet<string> = new Set(WEB.map((w) => w.key));

/** A Node.js service: a server framework, or (with no web frontend) a database or queue client. */
const NODE_BACKEND = [
  'express',
  '@nestjs/core',
  'fastify',
  'koa',
  '@hapi/hapi',
  'hono',
  'apollo-server',
  '@apollo/server',
  'graphql-yoga',
  '@trpc/server',
  'restify',
  '@adonisjs/core',
  '@loopback/core',
  '@feathersjs/feathers',
  'moleculer',
  'elysia',
  'pg',
  'mysql2',
  'mongoose',
  'mongodb',
  '@prisma/client',
  'typeorm',
  'sequelize',
  'knex',
  'kysely',
  'drizzle-orm',
  'bullmq',
  'kafkajs',
  'amqplib',
];

const BACKEND_FILES: { file: string; key: string; label: string }[] = [
  { file: 'go.mod', key: 'go', label: 'Go' },
  { file: 'pom.xml', key: 'java', label: 'Java (Maven)' },
  { file: 'build.gradle', key: 'java', label: 'Java (Gradle)' },
  { file: 'build.gradle.kts', key: 'kotlin', label: 'Kotlin (Gradle)' },
  { file: 'requirements.txt', key: 'python', label: 'Python' },
  { file: 'pyproject.toml', key: 'python', label: 'Python' },
  { file: 'Gemfile', key: 'ruby', label: 'Ruby' },
  { file: 'composer.json', key: 'php', label: 'PHP' },
  { file: 'Cargo.toml', key: 'rust', label: 'Rust' },
  { file: 'mix.exs', key: 'elixir', label: 'Elixir' },
];

export function detectStack(input: {
  /** Names of the files and folders at the repository's root. */
  files: string[];
  /** package.json's text, when there is one. */
  packageJson: string | null;
}): Stack {
  const files = new Set(input.files.map((f) => f.replace(/\/$/, '')));
  if (files.has('pubspec.yaml')) return { key: 'flutter', label: 'Flutter', family: 'mobile' };

  const pkg = parsePackage(input.packageJson);
  if (pkg) {
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    const has = (d: string | RegExp) =>
      typeof d === 'string' ? deps.includes(d) : deps.some((x) => d.test(x));
    if (has('react-native') || has('expo')) {
      return { key: 'react_native', label: 'React Native', family: 'mobile' };
    }
    if (has('electron')) return { key: 'electron', label: 'Electron', family: 'other' };
    const web = WEB.find((w) => has(w.dep));
    if (web) {
      const tool =
        web.key === 'react' || web.key === 'vue' || web.key === 'preact' || web.key === 'solid'
          ? has('vite')
            ? ' (Vite)'
            : has('react-scripts')
              ? ' (Create React App)'
              : has('webpack')
                ? ' (webpack)'
                : ''
          : '';
      return { key: web.key, label: `${web.label}${tool}`, family: 'web_frontend' };
    }
    if (NODE_BACKEND.some((d) => has(d))) {
      return { key: 'node_backend', label: 'Node.js backend', family: 'backend' };
    }
    if (pkg.workspaces || files.has('pnpm-workspace.yaml') || files.has('turbo.json')) {
      return { key: 'js_monorepo', label: 'JavaScript monorepo', family: 'other' };
    }
  }
  const backend = BACKEND_FILES.find((b) => files.has(b.file));
  if (backend) return { key: backend.key, label: backend.label, family: 'backend' };
  if (files.has('android') && files.has('ios')) {
    return { key: 'mobile', label: 'Mobile app', family: 'mobile' };
  }
  if (pkg || files.has('package.json')) {
    // Node with no web framework and no known server package: most often a service written
    // on Node's own http module, a worker or a script. The setup check on the branch decides.
    return { key: 'node', label: 'Node.js project', family: 'backend' };
  }
  if (files.has('index.html'))
    return { key: 'static', label: 'Static website', family: 'web_frontend' };
  return { key: 'unknown', label: 'Unknown project type', family: 'other' };
}

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: unknown;
}

function parsePackage(text: string | null): PackageJson | null {
  if (!text) return null;
  try {
    const p: unknown = JSON.parse(text);
    return p && typeof p === 'object' ? (p as PackageJson) : null;
  } catch {
    return null;
  }
}

/** What an AI employee works on: the stacks of its role template. Null: anything. */
export interface Specialty {
  /** "web frontends", for messages. */
  label: string;
  stacks: string[];
}

/** Null when the stack is in the specialty; else why it is not. */
export function outsideSpecialty(stack: Stack, specialty: Specialty | null): string | null {
  // Unknown (e.g. a nearly empty main branch): the setup check on the chosen branch decides.
  if (!specialty || stack.key === 'unknown' || specialty.stacks.includes(stack.key)) return null;
  return `${stack.label} is outside this employee's specialty (${specialty.label})`;
}
