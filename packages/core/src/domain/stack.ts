import { z } from 'zod';

export const StackInfo = z.object({
  stacks: z.array(z.string()),
  /** Starter palettes that fit the detected stacks. */
  suggestedPalettes: z.array(z.string()),
  /** Extra apt packages the bootstrap installs in the sandbox. */
  aptPackages: z.array(z.string()),
});
export type StackInfo = z.infer<typeof StackInfo>;

interface Rule {
  stack: string;
  names?: string[];
  suffixes?: string[];
  palettes?: string[];
  apt?: string[];
  /** Also matched below the top folder (monorepos: apps/app/pubspec.yaml). Otherwise top level only. */
  nested?: boolean;
}

const RULES: Rule[] = [
  { stack: 'node', names: ['package.json'] },
  { stack: 'python', names: ['pyproject.toml', 'requirements.txt', 'setup.py'], apt: ['python3', 'python3-venv', 'python3-pip'] },
  { stack: 'go', names: ['go.mod'], apt: ['golang-go'] },
  { stack: 'rust', names: ['Cargo.toml'], apt: ['rustc', 'cargo'] },
  { stack: 'flutter', names: ['pubspec.yaml'], palettes: ['flutter', 'android-dev'], nested: true },
  // Melos 6 and older; Melos 7 keeps its config in pubspec.yaml (`melos:`): see `melosScripts` below.
  { stack: 'melos', names: ['melos.yaml'], palettes: ['melos'], nested: true },
  { stack: 'xcode', names: ['Package.swift'], suffixes: ['.xcodeproj', '.xcworkspace'], palettes: ['ios-dev'] },
  {
    stack: 'gradle',
    names: ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradlew'],
    palettes: ['android-dev'],
    apt: ['openjdk-21-jdk-headless'],
  },
  {
    stack: 'docker-compose',
    names: ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'],
    palettes: ['docker-compose'],
  },
  { stack: 'devcontainer', names: ['.devcontainer', '.devcontainer.json'] },
  // Git needs no palette: the Git host feature fetches and pushes.
  { stack: 'git', names: ['.git'] },
];

/** How deep stack detection looks for `nested` rules (e.g. packages/app/pubspec.yaml). */
export const STACK_SCAN_DEPTH = 3;

/**
 * Detects stacks from the project's paths (relative, `/`-separated, as deep as
 * STACK_SCAN_DEPTH). Most rules look at the top folder only, so a Flutter
 * app's android/ and ios/ folders do not make it a Gradle or Xcode project;
 * Flutter and Melos are found anywhere (monorepos). `melosScripts`: the
 * project defines Melos scripts (Melos 7 keeps them in pubspec.yaml).
 */
export function detectStack(paths: readonly string[], opts: { melosScripts?: boolean } = {}): StackInfo {
  const top = paths.filter((p) => !p.includes('/'));
  const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
  const hits = RULES.filter((r) => {
    const pool = r.nested ? paths.map(base) : top;
    return (
      r.names?.some((n) => pool.includes(n)) ||
      r.suffixes?.some((s) => pool.some((e) => e.endsWith(s))) ||
      (r.stack === 'melos' && opts.melosScripts === true)
    );
  });
  const uniq = (xs: string[]) => [...new Set(xs)];
  return {
    stacks: hits.map((r) => r.stack),
    suggestedPalettes: uniq(hits.flatMap((r) => r.palettes ?? [])),
    aptPackages: uniq(hits.flatMap((r) => r.apt ?? [])),
  };
}
