# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

<#
.SYNOPSIS
    Gets the installed SDK versions for Agent 365 and Microsoft Agents packages.

.DESCRIPTION
    This script retrieves and logs the version numbers of installed SDK packages
    for Python, Node.js, or .NET runtimes. It outputs the versions to the console
    and to GitHub Actions step summary if running in CI.

.PARAMETER Runtime
    The runtime to check: 'python', 'nodejs', or 'dotnet'

.PARAMETER WorkingDirectory
    The working directory containing the project files

.EXAMPLE
    .\Get-SDKVersions.ps1 -Runtime python -WorkingDirectory "python/openai/sample-agent"
#>

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('python', 'nodejs', 'dotnet')]
    [string]$Runtime,

    [Parameter(Mandatory = $true)]
    [string]$WorkingDirectory
)

$ErrorActionPreference = 'Stop'

Write-Host "=== SDK Version Information ===" -ForegroundColor Cyan
Write-Host "Runtime: $Runtime" -ForegroundColor Gray
Write-Host "Directory: $WorkingDirectory" -ForegroundColor Gray
Write-Host ""

$versions = @()

switch ($Runtime) {
    'python' {
        Write-Host "Checking Python package versions..." -ForegroundColor Yellow
        
        Push-Location $WorkingDirectory
        try {
            # Get installed packages using uv
            $pipList = uv pip list --format=json | ConvertFrom-Json
            if ($LASTEXITCODE -ne 0) { throw "Could not read the installed Python packages in $WorkingDirectory" }
            
            if ($pipList) {
                # Agent 365 SDK packages (check first for exclusion from Agents SDK list)
                $a365Packages = $pipList | Where-Object { 
                    $_.name -like 'microsoft-agents-a365-*' -or 
                    $_.name -like 'microsoft_agents_a365_*'
                }
                
                # Microsoft Agents SDK packages (excluding A365 packages)
                $agentsSdkPackages = $pipList | Where-Object { 
                    $_.name -like 'microsoft-agents-*' -and 
                    $_.name -notlike 'microsoft-agents-a365-*' -and
                    $_.name -notlike 'microsoft_agents_a365_*'
                }
                
                Write-Host ""
                Write-Host "Microsoft Agents SDK Packages:" -ForegroundColor Green
                foreach ($pkg in $agentsSdkPackages) {
                    Write-Host "  $($pkg.name): $($pkg.version)"
                    $versions += [PSCustomObject]@{
                        Category = "Microsoft Agents SDK"
                        Package = $pkg.name
                        Version = $pkg.version
                    }
                }
                
                Write-Host ""
                Write-Host "Microsoft Agent 365 SDK Packages:" -ForegroundColor Green
                foreach ($pkg in $a365Packages) {
                    Write-Host "  $($pkg.name): $($pkg.version)"
                    $versions += [PSCustomObject]@{
                        Category = "Microsoft Agent 365 SDK"
                        Package = $pkg.name
                        Version = $pkg.version
                    }
                }
            }
            else {
                throw "No installed Python packages found in $WorkingDirectory"
            }
        }
        finally {
            Pop-Location
        }
    }
    
    'nodejs' {
        Write-Host "Checking Node.js package versions..." -ForegroundColor Yellow
        
        Push-Location $WorkingDirectory
        try {
            # Query the installed tree, including nested copies (not just hoisted packages).
            if (-not (Test-Path node_modules -PathType Container)) { throw "Run npm install in $WorkingDirectory first" }
            $packages = npm query '[name^="@microsoft/agents-"]' | ConvertFrom-Json
            if ($LASTEXITCODE -ne 0) { throw "Could not read the installed npm packages in $WorkingDirectory" }
            foreach ($pkg in $packages) {
                $category = if ($pkg.name -like '@microsoft/agents-a365-*') { "Microsoft Agent 365 SDK" } else { "Microsoft Agents SDK" }
                Write-Host "  $($pkg.name): $($pkg.version)"
                $versions += [PSCustomObject]@{ Category = $category; Package = $pkg.name; Version = $pkg.version }
            }
        }
        finally {
            Pop-Location
        }
    }
    
    'dotnet' {
        Write-Host "Checking .NET package versions..." -ForegroundColor Yellow
        
        Push-Location $WorkingDirectory
        try {
            $packages = dotnet list package --no-restore --include-transitive --format json | ConvertFrom-Json
            if ($LASTEXITCODE -ne 0 -or -not $packages.projects) { throw "Could not read the restored .NET packages in $WorkingDirectory" }
            foreach ($project in $packages.projects) {
                foreach ($framework in $project.frameworks) {
                    foreach ($pkg in (@($framework.topLevelPackages) + @($framework.transitivePackages))) {
                        if ($pkg.id -notlike 'Microsoft.Agents.*') { continue }
                        $category = if ($pkg.id -like 'Microsoft.Agents.A365.*') { "Microsoft Agent 365 SDK" } else { "Microsoft Agents SDK" }
                        Write-Host "  $($pkg.id): $($pkg.resolvedVersion)"
                        $versions += [PSCustomObject]@{ Category = $category; Package = $pkg.id; Version = $pkg.resolvedVersion }
                    }
                }
            }
        }
        finally {
            Pop-Location
        }
    }
}

$incompatible = $versions | Where-Object {
    $_.Category -eq "Microsoft Agent 365 SDK" -and
    ($_.Version -notmatch '^3\.\d+\.\d+$' -or $_.Package -match 'a365[._-]observability')
}
if ($incompatible) {
    $details = ($incompatible | ForEach-Object { "$($_.Package) $($_.Version)" }) -join ', '
    throw "Expected stable Agent 365 SDK v3 packages in $WorkingDirectory; found $details"
}

# Output to GitHub Actions step summary if available
if ($env:GITHUB_STEP_SUMMARY) {
    Write-Host ""
    Write-Host "Writing to GitHub Step Summary..." -ForegroundColor Gray
    
    $summary = @"
## SDK Versions ($Runtime)

| Category | Package | Version |
|----------|---------|---------|
"@
    
    foreach ($v in $versions) {
        $summary += "`n| $($v.Category) | ``$($v.Package)`` | ``$($v.Version)`` |"
    }
    
    $summary | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Append -Encoding utf8
}

# Output versions as JSON for potential downstream use
$versionsJson = $versions | ConvertTo-Json -Compress
Write-Host ""
Write-Host "SDK_VERSIONS_JSON=$versionsJson" -ForegroundColor Gray

return $versions
