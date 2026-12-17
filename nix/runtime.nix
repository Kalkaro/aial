{
  pkgs,
  version ? "unstable",
}:
let
  package = pkgs.callPackage ./package.nix { inherit version; };
in
{
  inherit package;

  shell = pkgs.mkShell {
    # ./launch.sh / ./aial need Quickshell, flock and setsid; rustc builds ./aial; Node.js and Python run the tests.
    packages = with pkgs; [
      bash
      coreutils
      util-linux
      quickshell
      rustc
      package
      nodejs
      python3
    ];
  };
}
