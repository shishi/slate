// File detection and Markdown fences share this explicit language catalog.
export const codeLanguages = [
  {
    id: "markdown",
    grammar: "markdown",
    aliases: "md markdown mkd",
    extensions: "md markdown mkd",
  },
  { id: "html", grammar: "html", aliases: "html htm", extensions: "html htm" },
  { id: "css", grammar: "css", aliases: "css", extensions: "css" },
  {
    id: "javascript",
    grammar: "javascript",
    aliases: "javascript js node ecmascript",
    extensions: "js mjs cjs",
  },
  { id: "javascript-jsx", grammar: "jsx", aliases: "jsx", extensions: "jsx" },
  {
    id: "typescript",
    grammar: "typescript",
    aliases: "typescript ts",
    extensions: "ts mts cts",
  },
  { id: "typescript-jsx", grammar: "tsx", aliases: "tsx", extensions: "tsx" },
  {
    id: "ruby",
    grammar: "ruby",
    aliases: "ruby rb rake rspec",
    extensions: "rb rake gemspec ru",
  },
  {
    id: "shellscript",
    grammar: "shellscript",
    aliases: "bash sh zsh shell shellscript",
    extensions: "sh bash zsh",
  },
  {
    id: "powershell",
    grammar: "powershell",
    aliases: "powershell ps1 pwsh",
    extensions: "ps1 psm1 psd1",
  },
  {
    id: "nushell",
    grammar: "nushell",
    aliases: "nushell nu",
    extensions: "nu",
  },
  {
    id: "python",
    grammar: "python",
    aliases: "python py",
    extensions: "py pyw",
  },
  { id: "sql", grammar: "sql", aliases: "sql", extensions: "sql" },
  {
    id: "postgresql",
    grammar: "postgresql",
    aliases: "postgresql postgres pgsql",
    extensions: "pgsql",
  },
  { id: "mysql", grammar: "mysql", aliases: "mysql", extensions: "mysql" },
  {
    id: "sqlite",
    grammar: "sqlite",
    aliases: "sqlite sqlite3",
    extensions: "sqlite",
  },
  { id: "json", grammar: "json", aliases: "json", extensions: "json map" },
  { id: "jsonc", grammar: "jsonc", aliases: "jsonc", extensions: "jsonc" },
  { id: "yaml", grammar: "yaml", aliases: "yaml yml", extensions: "yaml yml" },
  { id: "toml", grammar: "toml", aliases: "toml", extensions: "toml" },
  {
    id: "ini",
    grammar: "ini",
    aliases: "ini properties",
    extensions: "ini properties",
  },
  { id: "nix", grammar: "nix", aliases: "nix", extensions: "nix" },
  {
    id: "dockerfile",
    grammar: "dockerfile",
    aliases: "dockerfile docker",
    extensions: "dockerfile",
  },
  {
    id: "diff",
    grammar: "diff",
    aliases: "diff patch",
    extensions: "diff patch",
  },
  {
    id: "xml",
    grammar: "xml",
    aliases: "xml svg xhtml",
    extensions: "xml svg xsl xslt xsd",
  },
  { id: "http", grammar: "http", aliases: "http https", extensions: "http" },
  { id: "go", grammar: "go", aliases: "go golang", extensions: "go" },
  { id: "rust", grammar: "rust", aliases: "rust rs", extensions: "rs" },
  {
    id: "erb",
    grammar: "erb",
    aliases: "erb rhtml html.erb",
    extensions: "erb rhtml",
  },
  { id: "c", grammar: "c", aliases: "c", extensions: "c h" },
  {
    id: "cpp",
    grammar: "cpp",
    aliases: "cpp c++ cxx",
    extensions: "cpp cc cxx hpp hh hxx",
  },
  {
    id: "csharp",
    grammar: "csharp",
    aliases: "csharp c# cs",
    extensions: "cs csx",
  },
  {
    id: "graphql",
    grammar: "graphql",
    aliases: "graphql gql",
    extensions: "graphql gql",
  },
  {
    id: "protobuf",
    grammar: "proto",
    aliases: "protobuf proto",
    extensions: "proto",
  },
  { id: "hcl", grammar: "hcl", aliases: "hcl", extensions: "hcl" },
  {
    id: "terraform",
    grammar: "terraform",
    aliases: "terraform tf",
    extensions: "tf tfvars",
  },
  {
    id: "make",
    grammar: "make",
    aliases: "make makefile",
    extensions: "mk mak",
  },
  { id: "nginx", grammar: "nginx", aliases: "nginx", extensions: "nginx" },
  { id: "scss", grammar: "scss", aliases: "scss", extensions: "scss" },
  { id: "sass", grammar: "sass", aliases: "sass", extensions: "sass" },
  { id: "vue", grammar: "vue", aliases: "vue", extensions: "vue" },
  { id: "svelte", grammar: "svelte", aliases: "svelte", extensions: "svelte" },
  { id: "java", grammar: "java", aliases: "java", extensions: "java" },
  {
    id: "kotlin",
    grammar: "kotlin",
    aliases: "kotlin kt kts",
    extensions: "kt kts",
  },
  { id: "swift", grammar: "swift", aliases: "swift", extensions: "swift" },
  { id: "php", grammar: "php", aliases: "php", extensions: "php phtml" },
  { id: "lua", grammar: "lua", aliases: "lua", extensions: "lua" },
  {
    id: "vim",
    grammar: "viml",
    aliases: "vim viml vimscript",
    extensions: "vim",
  },
  {
    id: "elisp",
    grammar: "elisp",
    aliases: "elisp emacs-lisp",
    extensions: "el",
  },
  {
    id: "bat",
    grammar: "bat",
    aliases: "bat batch cmd dosbatch",
    extensions: "bat cmd",
  },
  { id: "fish", grammar: "fish", aliases: "fish", extensions: "fish" },
] as const;

export type SourceLanguage = (typeof codeLanguages)[number]["id"] | "plain";
export type CodeGrammar = (typeof codeLanguages)[number]["grammar"];

export function codeLanguageForName(name: string) {
  const normalized = name.trim().split(/\s+/u)[0]?.toLowerCase();
  return codeLanguages.find(
    (language) =>
      language.id === normalized ||
      language.aliases.split(" ").includes(normalized ?? ""),
  );
}

export function sourceLanguageForPath(path: string): SourceLanguage {
  const basename = path.split("/").at(-1) ?? "";
  if (
    /^(?:Gemfile|Rakefile|Guardfile|Brewfile|Vagrantfile)(?:\..*)?$/u.test(
      basename,
    )
  )
    return "ruby";
  if (/^(?:Dockerfile|Containerfile)(?:\..*)?$/iu.test(basename))
    return "dockerfile";
  if (/^(?:GNUmakefile|Makefile)(?:\..*)?$/iu.test(basename)) return "make";
  if (/^nginx(?:\..*)?\.conf$/iu.test(basename) || basename === "nginx.conf")
    return "nginx";
  if (/^\.?(?:bashrc|bash_profile|zshrc|zprofile)$/u.test(basename))
    return "shellscript";
  if (/^\.?(?:vimrc|gvimrc)$/u.test(basename)) return "vim";
  if (basename === ".emacs") return "elisp";
  const extension = basename.includes(".")
    ? basename.split(".").at(-1)?.toLowerCase()
    : undefined;
  return (
    codeLanguages.find((language) =>
      language.extensions.split(" ").includes(extension ?? ""),
    )?.id ?? "plain"
  );
}
