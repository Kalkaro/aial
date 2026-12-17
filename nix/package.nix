{
  lib,
  stdenv,
  rustc,
  makeBinaryWrapper,
  coreutils,
  util-linux,
  quickshell,
  version ? "unstable",
}:
stdenv.mkDerivation {
  pname = "aial";
  inherit version;

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../shell.qml
      ../Config.qml
      ../Spring.qml
      ../Theme.qml
      ../rofi-search.js
      ../launch.sh
      ../src
      ../fonts
      ../licenses
      ../LICENSE
    ];
  };

  nativeBuildInputs = [
    rustc
    makeBinaryWrapper
  ];

  dontConfigure = true;

  buildPhase = ''
    runHook preBuild

    rustc -C opt-level=3 -C lto=fat -C codegen-units=1 -C panic=abort -C strip=symbols -o aial src/main.rs

    runHook postBuild
  '';

  # The native launcher finds its QML next to itself, so it stays in share/aial
  # and bin/aial is a zero-bash binary wrapper putting Quickshell on PATH.
  installPhase = ''
    runHook preInstall

    mkdir -p $out/share/aial $out/bin
    cp -r aial shell.qml Config.qml Spring.qml Theme.qml rofi-search.js launch.sh fonts licenses LICENSE $out/share/aial/
    makeBinaryWrapper $out/share/aial/aial $out/bin/aial \
      --prefix PATH : ${
        lib.makeBinPath [
          coreutils
          util-linux
          quickshell
        ]
      }

    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck

    $out/bin/aial --help | grep -q 'Usage:'

    runHook postInstallCheck
  '';

  meta = {
    description = "Spotlight-style application launcher for Quickshell";
    homepage = "https://github.com/Kalkaro/aial";
    license = with lib.licenses; [
      mit
      ofl
    ];
    mainProgram = "aial";
    platforms = lib.platforms.linux;
  };
}
