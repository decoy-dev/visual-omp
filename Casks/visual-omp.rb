cask "visual-omp" do
  version "0.9.1"
  sha256 "eb32b2a7e3c3cf9823eb5ca9dd8cbe8ce09103f14042b81f20e5c91efac09367"

  url "https://github.com/decoy-dev/visual-omp/releases/download/v#{version}/visual-omp-#{version}-mac-arm64.dmg"
  name "visual-omp"
  desc "Desktop app for the omp (oh-my-pi) coding agent"
  homepage "https://github.com/decoy-dev/visual-omp"

  depends_on macos: :monterey

  app "visual-omp.app"

  # visual-omp is signed with the project's self-signed certificate without notarization, so macOS
  # can reject a quarantined copy as damaged. Remove this postflight step once Apple Developer ID
  # signing and notarization ship (see docs/RELEASING.md).
  postflight_steps do
    run "/usr/bin/xattr", args: ["-dr", "com.apple.quarantine", "{{appdir}}/visual-omp.app"]
  end

  on_intel do
    sha256 "e9dc5849d371c2c2fb5e510cefb8755d60180afff3a10848d17cdb4f079bb206"
    url "https://github.com/decoy-dev/visual-omp/releases/download/v#{version}/visual-omp-#{version}-mac-x64.dmg"
  end
end
