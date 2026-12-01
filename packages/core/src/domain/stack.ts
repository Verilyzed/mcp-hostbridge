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
}

const RULES: Rule[] = [
  { stack: 'node', names: ['package.json'] },
  { stack: 'python', names: ['pyproject.toml', 'requirements.txt', 'setup.py'], apt: ['python3', 'python3-venv', 'python3-pip'] },
  { stack: 'go', names: ['go.mod'], apt: ['golang-go'] },
  { stack: 'rust', names: ['Cargo.toml'], apt: ['rustc', 'cargo'] },
  { stack: 'flutter', names: ['pubspec.yaml'], palettes: ['flutter', 'android-dev'] },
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

/** Detects stacks from the names of the project's top-level entries. */
export function detectStack(entries: readonly string[]): StackInfo {
  const names = new Set(entries);
  const hits = RULES.filter(
    (r) => r.names?.some((n) => names.has(n)) || r.suffixes?.some((s) => entries.some((e) => e.endsWith(s))),
  );
  const uniq = (xs: string[]) => [...new Set(xs)];
  return {
    stacks: hits.map((r) => r.stack),
    suggestedPalettes: uniq(hits.flatMap((r) => r.palettes ?? [])),
    aptPackages: uniq(hits.flatMap((r) => r.apt ?? [])),
  };
}
