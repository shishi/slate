{ pkgs, runtime }:
let
  inherit (pkgs)
    bun
    coreutils
    dockerTools
    lib
    runCommand
    writeShellApplication
    ;
  inherit (lib) fileset;
  version = (lib.importJSON ./package.json).version;
  manifests = fileset.unions [
    ./bun.lock
    ./bunfig.toml
    ./package.json
    ./apps/server/package.json
    ./apps/web/package.json
  ];
  dependencySource = fileset.toSource {
    root = ./.;
    fileset = manifests;
  };
  dependencies =
    runCommand "slate-deps-${bun.version}-${baseNameOf dependencySource}"
      {
        nativeBuildInputs = [
          bun
          pkgs.cacert
        ];
        outputHashMode = "recursive";
        outputHashAlgo = "sha256";
        outputHash = "sha256-v2TNbCBRskmQbQY+zqBsZNVAXHNLEH7//tkqPhNu7mw=";
      }
      ''
        export HOME=$TMPDIR
        cp -r ${dependencySource}/. .
        chmod -R u+w apps
        bun install --frozen-lockfile --ignore-scripts --cpu=x64 --cpu=arm64
        # Bun does not always link the same commands for packages that depend
        # on each other, which would change the output hash between machines.
        # Only the commands of the workspace packages are used.
        rm -rf node_modules/.bun/*/node_modules/.bin
        mkdir -p "$out/apps/"{server,web}
        mv node_modules "$out/"
        mv apps/server/node_modules "$out/apps/server/"
        mv apps/web/node_modules "$out/apps/web/"
      '';

  withoutTests = fileset.fileFilter (file: !(lib.hasInfix ".test." file.name));
  mainSource = fileset.toSource {
    root = ./.;
    fileset = fileset.unions [
      manifests
      ./.gitignore
      ./biome.json
      ./orval.config.ts
      ./tsconfig.json
      ./apps/server/scripts/write-openapi.ts
      (fileset.difference ./apps/server/src ./apps/server/src/html-run-server.ts)
      ./apps/server/tsconfig.json
      ./apps/web/build-vault-content.ts
      ./apps/web/index.html
      ./apps/web/public
      ./apps/web/tsconfig.json
      ./apps/web/vite.config.ts
      ./apps/web/worker
      (fileset.difference (withoutTests ./apps/web/src) ./apps/web/src/api/generated.ts)
      (withoutTests ./shared)
    ];
  };

  mainBuild = runCommand "slate-main" { nativeBuildInputs = [ bun ]; } ''
    export HOME=$TMPDIR
    cp -r ${mainSource}/. .
    chmod -R u+w apps
    cp -r ${dependencies}/. .
    ln -s ${bun}/bin/bun "$TMPDIR/node"
    PATH="$TMPDIR:$PATH" patchShebangs $(realpath node_modules/.bin/{orval,biome,vite})
    BIOME_BINARY="@biomejs/cli-linux-$(bun -p process.arch)-musl/biome" bun run generate:api
    bun build apps/server/src/{index,backup-cli}.ts --target=bun --outdir="$out/apps/server/dist"
    bun --filter @slate/web build
    mkdir -p "$out/apps/web"
    cp -r apps/web/dist "$out/apps/web/"
  '';

  runBuild = runCommand "slate-run" { nativeBuildInputs = [ bun ]; } ''
    cp ${./apps/server/src/html-run-server.ts} html-run-server.ts
    bun build html-run-server.ts --target=bun --outdir="$out"
  '';

  common = {
    User = "10001:10001";
    WorkingDir = "/app";
    Labels."org.opencontainers.image.source" = "https://github.com/shishi/slate";
  };
  inputLabel = "io.github.shishi.slate.nix-inputs";
  mkImage =
    args:
    let
      inputHash = builtins.hashString "sha256" (
        builtins.unsafeDiscardStringContext (
          builtins.toJSON {
            inherit args;
            nixpkgs = toString pkgs.path;
          }
        )
      );
    in
    {
      inherit inputHash;
      ref = "${args.name}:${args.tag}";
      archive = dockerTools.buildLayeredImage (
        args
        // {
          config = args.config // {
            Labels = (args.config.Labels or { }) // {
              ${inputLabel} = inputHash;
            };
          };
        }
      );
    };

  mainImage = mkImage {
    name = "ghcr.io/shishi/slate";
    tag = "nix";
    contents = runtime;
    # Keep /vault and /state out of the image and its Volumes, so that a container without
    # both mounts stops at startup instead of saving notes in the container or an anonymous volume.
    extraCommands = ''
      mkdir -p app tmp
      chmod 1777 tmp
      cp -r ${mainBuild}/. app/
      ${coreutils}/bin/mv --help | grep -q -- '--no-copy'
      ${coreutils}/bin/mv --help | grep -q -- '--exchange'
    '';
    config = common // {
      Cmd = [
        "bun"
        "apps/server/dist/index.js"
      ];
      Env = [
        "PATH=/bin"
        "HOST=0.0.0.0"
        "PORT=8787"
        "SLATE_ALLOWED_ORIGIN=http://127.0.0.1:8787"
        "SLATE_STATE_ROOT=/state"
        "SLATE_VAULT_ROOT=/vault"
        "SLATE_VERSION=${version}"
        "SLATE_WEB_ROOT=/app/apps/web/dist"
      ];
      ExposedPorts."8787/tcp" = { };
    };
  };

  runImage = mkImage {
    name = "ghcr.io/shishi/slate-run";
    tag = "nix";
    contents = [ bun ];
    extraCommands = ''
      mkdir app
      cp ${runBuild}/html-run-server.js app/
    '';
    config = common // {
      Cmd = [
        "bun"
        "html-run-server.js"
      ];
      Env = [
        "PATH=/bin"
        "HOST=0.0.0.0"
        "PORT=8789"
      ];
      ExposedPorts."8789/tcp" = { };
    };
  };
in
{
  default = writeShellApplication {
    name = "slate";
    runtimeInputs = runtime;
    text = ''
      export SLATE_ALLOWED_ORIGIN="''${SLATE_ALLOWED_ORIGIN-http://127.0.0.1:''${PORT-8787}}"
      export SLATE_RUN_ORIGIN="''${SLATE_RUN_ORIGIN-http://127.0.0.1:8789}"
      export SLATE_VERSION="''${SLATE_VERSION-${version}}"
      export SLATE_WEB_ROOT=${mainBuild}/apps/web/dist
      exec bun --no-env-file ${mainBuild}/apps/server/dist/index.js "$@"
    '';
  };
  run = writeShellApplication {
    name = "slate-run";
    runtimeInputs = [ bun ];
    text = ''
      export SLATE_MAIN_ORIGIN="''${SLATE_MAIN_ORIGIN-http://127.0.0.1:8787}"
      exec bun --no-env-file ${runBuild}/html-run-server.js "$@"
    '';
  };
  docker = mainImage.archive;
  docker-run = runImage.archive;
  # scripts/sync-nix-pins.sh builds this alone to learn the hash that outputHash needs.
  inherit dependencies;
  docker-load = writeShellApplication {
    name = "docker-load";
    text = ''
      load_image() {
        local ref=$1 expected=$2 stream=$3 current
        if current=$(docker image inspect --format '{{ index .Config.Labels "${inputLabel}" }}' "$ref" 2>/dev/null) &&
          [[ "$current" == "$expected" ]]; then
          printf '%s is up to date.\n' "$ref"
        else
          "$stream" | docker load
        fi
      }

      ${lib.concatMapStringsSep "\n"
        (
          image:
          "load_image ${
            lib.escapeShellArgs [
              image.ref
              image.inputHash
              image.archive.stream
            ]
          }"
        )
        [
          mainImage
          runImage
        ]
      }
    '';
  };
}
