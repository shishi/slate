{
  description = "Slate development shell";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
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
          in
          {
            name = system;
            value.default = pkgs.mkShell {
              packages = [
                pkgs.bun
                pkgs.coreutils
                pkgs.nodejs
              ];
            };
          }
        ) systems
      );
    };
}
