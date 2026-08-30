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
            webkitRuntime = pkgs.playwright-driver.components.webkit;
          in
          {
            name = system;
            value.default = pkgs.mkShell {
              packages = [
                pkgs.bun
                pkgs.coreutils
                pkgs.nodejs
              ] ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [ webkitRuntime ];
              shellHook = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
                slate_webkit_library_path="$(${pkgs.nix}/bin/nix-store --query --requisites ${webkitRuntime} | ${pkgs.gnused}/bin/sed 's|$|/lib|' | ${pkgs.coreutils}/bin/paste -sd: -)"
                export SLATE_WEBKIT_LIBRARY_PATH="$slate_webkit_library_path"
                export SLATE_WEBKIT_GIO_MODULES="${pkgs.glib-networking}/lib/gio/modules"
                export PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=true
                unset NO_COLOR
                unset slate_webkit_library_path
              '';
            };
          }
        ) systems
      );
    };
}
