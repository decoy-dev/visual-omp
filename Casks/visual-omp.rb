cask "visual-omp" do
  version "0.9.0"
  sha256 "2b0cd82406eae836cca4b955893b610a6f5da0c10889e7e7ef1fd483e9e67c88"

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
    sha256 "0ffa7be33ffedfdbf611b4fbeafbab7860c025144fad78c86c071766b1ecf5d3"
    url "https://github.com/decoy-dev/visual-omp/releases/download/v#{version}/visual-omp-#{version}-mac-x64.dmg"
  end
end
