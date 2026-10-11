{
  description = "Slate development shell";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  inputs.nixpkgs-browser.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs, nixpkgs-browser }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
    in
    {
      devShells = builtins.listToAttrs (
        map (
          system:
          let
            pkgs = import nixpkgs { inherit system; };
            browserPkgs = import nixpkgs-browser { inherit system; };
            devPackages = [
              pkgs.bun
              pkgs.coreutils
              pkgs.nodejs
            ];
          in
          {
            name = system;
            value = {
              default = pkgs.mkShell { packages = devPackages; };
            } // pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
              ci = pkgs.mkShell {
                packages = devPackages ++ [
                  pkgs.actionlint
                  browserPkgs.chromium
                ];
                PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = "${browserPkgs.chromium}/bin/chromium";
              };
            };
          }
        ) systems
      );
    };
}
