cask "visual-omp" do
  version "1.0.1"
  sha256 "4e322be5064683fe290b84d890aae9b4fda26ecac80aa63add7e26a6b0815d0b"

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
    sha256 "cf24fc0e36636091384bffa78b3de65887ec5456751765864d1825d051a93946"
    url "https://github.com/decoy-dev/visual-omp/releases/download/v#{version}/visual-omp-#{version}-mac-x64.dmg"
  end
end
