use super::root::Root;
use super::start::Start;

const LOCK_FILES: &[&str] = &[
    "package-lock.json",
    "bun.lockb",
    "bun.lock",
    "pnpm-lock.yaml",
    "yarn.lock",
];
pub const PROGRAMS: &str = "$PROGRAMS";

#[derive(Clone, Copy, Debug)]
pub struct BuiltIn {
    pub id: &'static str,
    pub extensions: &'static [&'static str],
    pub root: Root,
    pub start: Start,
}

pub const BUILT_IN: &[BuiltIn] = &[
    BuiltIn {
        id: "astro",
        extensions: &[".astro"],
        root: Root::Near(LOCK_FILES),
        start: Start::Astro,
    },
    BuiltIn {
        id: "bash",
        extensions: &[".sh", ".bash", ".zsh", ".ksh"],
        root: Root::Folder,
        start: Start::Npm {
            program: "bash-language-server",
            package: "bash-language-server",
            binary: None,
            args: &["start"],
        },
    },
    BuiltIn {
        id: "biome",
        extensions: &[
            ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".jsonc",
            ".vue", ".astro", ".svelte", ".css", ".graphql", ".gql", ".html",
        ],
        root: Root::Near(&[
            "biome.json",
            "biome.jsonc",
            "package-lock.json",
            "bun.lockb",
            "bun.lock",
            "pnpm-lock.yaml",
            "yarn.lock",
        ]),
        start: Start::Biome,
    },
    BuiltIn {
        id: "csharp",
        extensions: &[".cs", ".csx"],
        root: Root::Near(&[".slnx", ".sln", ".csproj", "global.json"]),
        start: Start::Roslyn { is_razor: false },
    },
    BuiltIn {
        id: "clangd",
        extensions: &[
            ".c", ".cpp", ".cc", ".cxx", ".c++", ".h", ".hpp", ".hh", ".hxx", ".h++",
        ],
        root: Root::Near(&["compile_commands.json", "compile_flags.txt", ".clangd"]),
        start: Start::Clangd,
    },
    BuiltIn {
        id: "clojure-lsp",
        extensions: &[".clj", ".cljs", ".cljc", ".edn"],
        root: Root::Near(&[
            "deps.edn",
            "project.clj",
            "shadow-cljs.edn",
            "bb.edn",
            "build.boot",
        ]),
        start: Start::Found {
            program: "clojure-lsp",
            args: &["listen"],
        },
    },
    BuiltIn {
        id: "dart",
        extensions: &[".dart"],
        root: Root::Near(&["pubspec.yaml", "analysis_options.yaml"]),
        start: Start::Found {
            program: "dart",
            args: &["language-server", "--lsp"],
        },
    },
    BuiltIn {
        id: "deno",
        extensions: &[".ts", ".tsx", ".js", ".jsx", ".mjs"],
        root: Root::Strict(&["deno.json", "deno.jsonc"]),
        start: Start::Found {
            program: "deno",
            args: &["lsp"],
        },
    },
    BuiltIn {
        id: "dockerfile",
        extensions: &[".dockerfile", "Dockerfile"],
        root: Root::Folder,
        start: Start::Npm {
            program: "docker-langserver",
            package: "dockerfile-language-server-nodejs",
            binary: None,
            args: &["--stdio"],
        },
    },
    BuiltIn {
        id: "eslint",
        extensions: &[
            ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue",
        ],
        root: Root::Near(LOCK_FILES),
        start: Start::Eslint,
    },
    BuiltIn {
        id: "elixir-ls",
        extensions: &[".ex", ".exs"],
        root: Root::Near(&["mix.exs", "mix.lock"]),
        start: Start::Elixir,
    },
    BuiltIn {
        id: "fsharp",
        extensions: &[".fs", ".fsi", ".fsx", ".fsscript"],
        root: Root::Near(&[".slnx", ".sln", ".fsproj", "global.json"]),
        start: Start::Install {
            program: "fsautocomplete",
            needs: &["dotnet"],
            command: &[
                "dotnet",
                "tool",
                "install",
                "fsautocomplete",
                "--tool-path",
                PROGRAMS,
            ],
            args: &[],
        },
    },
    BuiltIn {
        id: "gleam",
        extensions: &[".gleam"],
        root: Root::Near(&["gleam.toml"]),
        start: Start::Found {
            program: "gleam",
            args: &["lsp"],
        },
    },
    BuiltIn {
        id: "gopls",
        extensions: &[".go"],
        root: Root::Near(&["go.work"]),
        start: Start::Install {
            program: "gopls",
            needs: &["go"],
            command: &["go", "install", "golang.org/x/tools/gopls@latest"],
            args: &[],
        },
    },
    BuiltIn {
        id: "haskell-language-server",
        extensions: &[".hs", ".lhs"],
        root: Root::Near(&["stack.yaml", "cabal.project", "hie.yaml", "*.cabal"]),
        start: Start::Found {
            program: "haskell-language-server-wrapper",
            args: &["--lsp"],
        },
    },
    BuiltIn {
        id: "jdtls",
        extensions: &[".java"],
        root: Root::Java,
        start: Start::Java,
    },
    BuiltIn {
        id: "julials",
        extensions: &[".jl"],
        root: Root::Near(&["Project.toml", "Manifest.toml", "*.jl"]),
        start: Start::Found {
            program: "julia",
            args: &[
                "--startup-file=no",
                "--history-file=no",
                "-e",
                "using LanguageServer; runserver()",
            ],
        },
    },
    BuiltIn {
        id: "kotlin-ls",
        extensions: &[".kt", ".kts"],
        root: Root::Near(&["settings.gradle.kts", "settings.gradle"]),
        start: Start::Kotlin,
    },
    BuiltIn {
        id: "lua-ls",
        extensions: &[".lua"],
        root: Root::Near(&[
            ".luarc.json",
            ".luarc.jsonc",
            ".luacheckrc",
            ".stylua.toml",
            "stylua.toml",
            "selene.toml",
            "selene.yml",
        ]),
        start: Start::Lua,
    },
    BuiltIn {
        id: "nixd",
        extensions: &[".nix"],
        root: Root::Nix,
        start: Start::Found {
            program: "nixd",
            args: &[],
        },
    },
    BuiltIn {
        id: "ocaml-lsp",
        extensions: &[".ml", ".mli"],
        root: Root::Near(&["dune-project", "dune-workspace", ".merlin", "opam"]),
        start: Start::Found {
            program: "ocamllsp",
            args: &[],
        },
    },
    BuiltIn {
        id: "oxlint",
        extensions: &[
            ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".astro",
            ".svelte",
        ],
        root: Root::Near(&[
            ".oxlintrc.json",
            "package-lock.json",
            "bun.lockb",
            "bun.lock",
            "pnpm-lock.yaml",
            "yarn.lock",
            "package.json",
        ]),
        start: Start::Oxlint,
    },
    BuiltIn {
        id: "php intelephense",
        extensions: &[".php"],
        root: Root::Near(&["composer.json", "composer.lock", ".php-version"]),
        start: Start::Npm {
            program: "intelephense",
            package: "intelephense",
            binary: None,
            args: &["--stdio"],
        },
    },
    BuiltIn {
        id: "prisma",
        extensions: &[".prisma"],
        root: Root::Unless {
            near: &["schema.prisma", "prisma/schema.prisma", "prisma"],
            unless: &["package.json"],
        },
        start: Start::Found {
            program: "prisma",
            args: &["language-server"],
        },
    },
    BuiltIn {
        id: "pyright",
        extensions: &[".py", ".pyi"],
        root: Root::Near(&[
            "pyproject.toml",
            "setup.py",
            "setup.cfg",
            "requirements.txt",
            "Pipfile",
            "pyrightconfig.json",
        ]),
        start: Start::Pyright,
    },
    BuiltIn {
        id: "razor",
        extensions: &[".razor", ".cshtml"],
        root: Root::Near(&[".slnx", ".sln", ".csproj", "global.json"]),
        start: Start::Roslyn { is_razor: true },
    },
    BuiltIn {
        id: "ruby-lsp",
        extensions: &[".rb", ".rake", ".gemspec", ".ru"],
        root: Root::Near(&["Gemfile"]),
        start: Start::Install {
            program: "rubocop",
            needs: &["ruby", "gem"],
            command: &["gem", "install", "rubocop", "--bindir", PROGRAMS],
            args: &["--lsp"],
        },
    },
    BuiltIn {
        id: "rust",
        extensions: &[".rs"],
        root: Root::Rust,
        start: Start::Found {
            program: "rust-analyzer",
            args: &[],
        },
    },
    BuiltIn {
        id: "sourcekit-lsp",
        extensions: &[".swift", ".objc", "objcpp"],
        root: Root::Near(&["Package.swift", "*.xcodeproj", "*.xcworkspace"]),
        start: Start::SourceKit,
    },
    BuiltIn {
        id: "svelte",
        extensions: &[".svelte"],
        root: Root::Near(LOCK_FILES),
        start: Start::Npm {
            program: "svelteserver",
            package: "svelte-language-server",
            binary: None,
            args: &["--stdio"],
        },
    },
    BuiltIn {
        id: "terraform",
        extensions: &[".tf", ".tfvars"],
        root: Root::Near(&[".terraform.lock.hcl", "terraform.tfstate", "*.tf"]),
        start: Start::Terraform,
    },
    BuiltIn {
        id: "texlab",
        extensions: &[".tex", ".bib"],
        root: Root::Near(&[".latexmkrc", "latexmkrc", ".texlabroot", "texlabroot"]),
        start: Start::Texlab,
    },
    BuiltIn {
        id: "tinymist",
        extensions: &[".typ", ".typc"],
        root: Root::Near(&["typst.toml"]),
        start: Start::Tinymist,
    },
    BuiltIn {
        id: "ty",
        extensions: &[".py", ".pyi"],
        root: Root::Near(&[
            "pyproject.toml",
            "ty.toml",
            "setup.py",
            "setup.cfg",
            "requirements.txt",
            "Pipfile",
            "pyrightconfig.json",
        ]),
        start: Start::Ty,
    },
    BuiltIn {
        id: "typescript",
        extensions: &[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
        root: Root::Unless {
            near: LOCK_FILES,
            unless: &["deno.json", "deno.jsonc"],
        },
        start: Start::Typescript,
    },
    BuiltIn {
        id: "vue",
        extensions: &[".vue"],
        root: Root::Near(LOCK_FILES),
        start: Start::Npm {
            program: "vue-language-server",
            package: "@vue/language-server",
            binary: None,
            args: &["--stdio"],
        },
    },
    BuiltIn {
        id: "yaml-ls",
        extensions: &[".yaml", ".yml"],
        root: Root::Near(LOCK_FILES),
        start: Start::Npm {
            program: "yaml-language-server",
            package: "yaml-language-server",
            binary: None,
            args: &["--stdio"],
        },
    },
    BuiltIn {
        id: "zls",
        extensions: &[".zig", ".zon"],
        root: Root::Near(&["build.zig"]),
        start: Start::Zls,
    },
];
