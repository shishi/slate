{
  description = "Slate packages, development environment, and Docker images";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  inputs.nixpkgs-browser.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { nixpkgs, nixpkgs-browser, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      # The tools that Slate needs to build and run. The devShell and deployments share them.
      runtimePackages = pkgs: [
        pkgs.bun
        pkgs.coreutils
      ];
      runtimeFor =
        pkgs:
        pkgs.buildEnv {
          name = "slate-runtime";
          paths = runtimePackages pkgs;
          pathsToLink = [ "/bin" ];
        };
    in
    {
      packages = nixpkgs.lib.genAttrs systems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          runtime = runtimeFor pkgs;
        }
        // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux (
          import ./docker.nix {
            inherit pkgs;
            runtime = runtimePackages pkgs;
          }
        )
      );

      devShells = builtins.listToAttrs (
        map (
          system:
          let
            pkgs = import nixpkgs { inherit system; };
            browserPkgs = import nixpkgs-browser {
              inherit system;
              config.allowUnfreePredicate = pkg: pkgs.lib.getName pkg == "microsoft-edge";
            };
            playwright = pkgs.playwright-driver;
            playwrightVersion = (pkgs.lib.importJSON ./package.json).devDependencies."@playwright/test";
            hasEdge = pkgs.lib.meta.availableOn pkgs.stdenv.hostPlatform browserPkgs.microsoft-edge;
            chromiumExecutable =
              if pkgs.stdenv.hostPlatform.isLinux then
                "${browserPkgs.chromium}/bin/chromium"
              else
                "${browserPkgs.playwright-driver.components.chromium}/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
            webkit =
              if pkgs.stdenv.hostPlatform.isLinux then
                pkgs.writeShellScript "slate-webkit" ''
                  export LD_LIBRARY_PATH=${pkgs.lib.makeLibraryPath [ pkgs.libglvnd ]}
                  export __EGL_VENDOR_LIBRARY_FILENAMES=${pkgs.mesa}/share/glvnd/egl_vendor.d/50_mesa.json
                  export LIBGL_ALWAYS_SOFTWARE=1
                  exec ${playwright.components.webkit}/pw_run.sh "$@"
                ''
              else
                "${playwright.components.webkit}/pw_run.sh";
            androidDriver = pkgs.fetchzip {
              url = "https://cdn.playwright.dev/dbazure/download/playwright/builds/android/1001/android.zip";
              stripRoot = false;
              hash = "sha256-xjEFp98flYvxqj8OMOyp8mRSPHr164F09EtyOtJLzZM=";
            };
            browsers = pkgs.linkFarm "slate-playwright-browsers" [
              {
                name = "ffmpeg-${playwright.browsersJSON.ffmpeg.revision}";
                path = playwright.components.ffmpeg;
              }
              {
                name = "android-1001";
                path = androidDriver;
              }
            ];
            development =
              assert pkgs.lib.assertMsg (
                playwright.version == playwrightVersion
              ) "Keep @playwright/test and the nixpkgs Playwright browser bundle at the same version";
              pkgs.mkShell (
                {
                  packages = [
                    (runtimeFor pkgs)
                    pkgs.git
                    pkgs.actionlint
                    pkgs.nixfmt
                    pkgs.android-tools
                  ]
                  ++ pkgs.lib.optionals hasEdge [ browserPkgs.microsoft-edge ];
                  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = chromiumExecutable;
                  PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH = toString webkit;
                  PLAYWRIGHT_BROWSERS_PATH = toString browsers;
                  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
                  # Nix browser closures provide libraries through their patched runtime paths.
                  PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "1";
                }
                // pkgs.lib.optionalAttrs hasEdge {
                  PLAYWRIGHT_EDGE_EXECUTABLE_PATH = pkgs.lib.getExe browserPkgs.microsoft-edge;
                }
              );
          in
          {
            name = system;
            value = {
              default = development;
              ci = development;
            };
          }
        ) systems
      );
    };
}
