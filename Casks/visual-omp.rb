cask "visual-omp" do
  version "1.0.4"
  sha256 "53467f6f1d083cf84fb125142972a3984746e67a68156e8e568b1e02da8ce81e"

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
    sha256 "8a5cd97e60f6b18405807dade35f9d460b96e9b8070a136b6f95aa754a60a3bf"
    url "https://github.com/decoy-dev/visual-omp/releases/download/v#{version}/visual-omp-#{version}-mac-x64.dmg"
  end
end
