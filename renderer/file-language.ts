const languageByExtension: Record<string, string> = {
  bash: 'bash',
  c: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  diff: 'diff',
  go: 'go',
  graphql: 'graphql',
  gql: 'graphql',
  h: 'c',
  hpp: 'cpp',
  html: 'xml',
  ini: 'ini',
  java: 'java',
  js: 'javascript',
  json: 'json',
  jsonc: 'json',
  jsx: 'jsx',
  kt: 'kotlin',
  kts: 'kotlin',
  less: 'less',
  lua: 'lua',
  m: 'objectivec',
  md: 'markdown',
  markdown: 'markdown',
  mjs: 'javascript',
  mm: 'objectivec',
  patch: 'diff',
  php: 'php',
  pl: 'perl',
  py: 'python',
  r: 'r',
  rb: 'ruby',
  rs: 'rust',
  scss: 'scss',
  sh: 'shell',
  sql: 'sql',
  svelte: 'xml',
  swift: 'swift',
  toml: 'ini',
  ts: 'typescript',
  tsx: 'tsx',
  vb: 'vbnet',
  vue: 'xml',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  zsh: 'bash',
};

const languageByFilename: Record<string, string> = {
  '.editorconfig': 'ini',
  '.gitignore': 'plaintext',
  'dockerfile': 'bash',
  'gemfile': 'ruby',
  'makefile': 'makefile',
  'podfile': 'ruby',
};

export function fileLanguage(path: string | null | undefined): string | undefined {
  if (!path) return undefined;
  const filename = path.split('/').at(-1)?.toLocaleLowerCase() ?? '';
  const special = languageByFilename[filename];
  if (special) return special;
  const extension = filename.includes('.') ? filename.split('.').at(-1) : undefined;
  return extension ? languageByExtension[extension] : undefined;
}
