/**
 * Package boundaries from docs/design.md ("Package boundaries").
 * @type {import('dependency-cruiser').IConfiguration}
 */
module.exports = {
  forbidden: [
    {
      name: 'core-is-pure',
      comment: 'packages/core may only depend on zod and itself; no Node built-ins.',
      severity: 'error',
      from: { path: '^packages/core/src' },
      to: {
        pathNot: ['^packages/core/src', 'node_modules/zod/'],
      },
    },
    {
      name: 'core-no-node-builtins',
      severity: 'error',
      from: { path: '^packages/core/src' },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'providers-only-core',
      comment: 'A provider may depend on core, never on apps or on another provider.',
      severity: 'error',
      from: { path: '^packages/providers/([^/]+)/src' },
      to: {
        path: '^(apps|packages/providers)/',
        pathNot: '^packages/providers/$1/',
      },
    },
    {
      name: 'nobody-imports-daemon',
      severity: 'error',
      from: { pathNot: '^apps/daemon' },
      to: { path: '^apps/daemon' },
    },
    {
      name: 'web-only-core',
      severity: 'error',
      from: { path: '^apps/web/src' },
      to: { path: '^(apps/(?!web)|packages/(?!core))' },
    },
    {
      name: 'vscode-only-core',
      comment: 'The VS Code extension talks to the daemon over HTTP; it shares only types with core.',
      severity: 'error',
      from: { path: '^apps/vscode/src' },
      to: { path: '^(apps/(?!vscode)|packages/(?!core))' },
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(dist|node_modules)/' },
    tsPreCompilationDeps: true,
    combinedDependencies: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      mainFields: ['module', 'main', 'types'],
    },
  },
};
