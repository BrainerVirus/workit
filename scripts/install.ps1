# Installs the `workit` command on Windows without Node or npm
# (docs/agents/compiled.md): fetches the CLI and its compiled program from the
# npm registry and lets the program install itself. It changes no agent.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $registry = if ($env:npm_config_registry) { $env:npm_config_registry } else { 'https://registry.npmjs.org' }
  $registry = $registry.TrimEnd('/')
  # The system's own: a 32-bit or x64 PowerShell on arm64 names only itself.
  $machine = [Environment]::GetEnvironmentVariable('PROCESSOR_ARCHITECTURE', 'Machine')
  $cpu = switch ($machine) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw "workit: no compiled program for $machine" } }
  $version = (Invoke-RestMethod "$registry/@workit-dev/cli/latest").version
  $temp = Join-Path ([IO.Path]::GetTempPath()) "workit-install-$PID"
  try {
    foreach ($name in 'cli', "program-win32-$cpu") {
      $into = "$temp\node_modules\@workit-dev\$name"
      New-Item -ItemType Directory -Force $into | Out-Null
      Invoke-WebRequest -UseBasicParsing "$registry/@workit-dev/$name/-/$name-$version.tgz" -OutFile "$temp\$name.tgz"
      # Windows' own tar: one of Git for Windows takes C: for a host.
      & "$env:SystemRoot\System32\tar.exe" -xzf "$temp\$name.tgz" -C $into --strip-components=1
      if ($LASTEXITCODE -ne 0) { throw "workit: tar could not unpack $name" }
    }
    & "$temp\node_modules\@workit-dev\program-win32-$cpu\bin\workit-program.exe" "$temp\node_modules\@workit-dev\cli\dist\index.js" upgrade --cli --hosts=none --yes
    if ($LASTEXITCODE -ne 0) { throw "workit: the install ended with $LASTEXITCODE" }
  } finally {
    Remove-Item -Recurse -Force $temp -ErrorAction SilentlyContinue
  }
}
