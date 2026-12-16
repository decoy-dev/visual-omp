cask "visual-omp" do
  version "1.0.0"
  sha256 "8b31999fccc5bdb549d93e8f762eb89ddf512cfbe003bb76fe4102fb628f17c8"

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
    sha256 "366947965e6d8fb1a59501f118396d1d8ca0239d086a52fd4622414a2a53330e"
    url "https://github.com/decoy-dev/visual-omp/releases/download/v#{version}/visual-omp-#{version}-mac-x64.dmg"
  end
end
